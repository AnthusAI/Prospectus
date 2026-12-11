import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ControlConflict,
  type ConditionalControlStore,
  type ControlCondition,
  type ControlObject,
} from "../server/control-store";
import { IntakeService, type IntakeOptions } from "../server/intake";
import { REAL_CONTACT_POLICY } from "../server/intake-contact-policy";
import type { SpamResult, SpamVerdict } from "../server/intake-spam";
import {
  deliverLeadAlertWithoutBlocking,
  lambdaLeadNotifier,
  leadAlertFor,
  leadReviewIsRejected,
  type LeadAlertRequest,
} from "../server/lead-alert";
import type { IssueRecord } from "../src/client";

class MemoryControls implements ConditionalControlStore {
  objects = new Map<string, ControlObject>();
  async getControl(path: string) {
    const object = this.objects.get(path);
    return object ? structuredClone(object) : null;
  }
  async putControl(path: string, bytes: string, condition: ControlCondition) {
    const current = this.objects.get(path);
    if ("absent" in condition ? Boolean(current) : current?.revision !== condition.revision)
      throw new ControlConflict("CAS failed");
    const object = { bytes, revision: createHash("sha256").update(bytes).digest("hex") };
    this.objects.set(path, object);
    return structuredClone(object);
  }
}

const fakeCrm = () => {
  const records = new Map<string, IssueRecord>();
  const request: IntakeOptions["request"] = async (path, init) => {
    if (!init?.method) {
      if (path.startsWith("/issues?")) {
        const fields = JSON.parse(new URL(path, "http://local").searchParams.get("fields")!);
        return {
          issues: [...records.values()].filter(
            (record) => record.issue.custom?.contact_email === fields[0].value,
          ),
        };
      }
      return structuredClone(records.get(decodeURIComponent(path.slice("/issues/".length)))!);
    }
    const body = JSON.parse(String(init.body));
    if (init.method === "POST") {
      const record = {
        issue: { id: `prsp-${records.size + 1}`, ...body, status: "new", priority: 2 },
        revision: "1",
      } as IssueRecord;
      records.set(record.issue.id, structuredClone(record));
      return record;
    }
    const id = decodeURIComponent(path.slice("/issues/".length));
    const current = structuredClone(records.get(id)!);
    const updated = {
      issue: { ...current.issue, custom: { ...current.issue.custom, ...body.custom } },
      revision: String(Number(current.revision) + 1),
    } as IssueRecord;
    records.set(id, structuredClone(updated));
    return updated;
  };
  return { records, request };
};

const scorerReturning = (verdict: SpamVerdict) => (): SpamResult => ({
  score: verdict === "clean" ? 0 : 0.5,
  verdict,
  reasons: [],
  hints: [],
  evidence: {},
  protected: false,
});

const submission = (changes: Record<string, unknown> = {}) => ({
  submission_id: randomUUID(),
  name: "Alex Example",
  email: "alex@example.com",
  company: "Example Studio",
  message: "Please show the Papyrus demo to our contracts team next week.",
  website: "",
  notice_version: "contact-v1",
  marketing_opt_in: false,
  page_path: "/engage",
  campaign: {},
  ...changes,
});

async function openWithNotifier(
  verdict: SpamVerdict,
  leadNotifier: (request: LeadAlertRequest) => Promise<void>,
  crm = fakeCrm(),
) {
  const directory = await mkdtemp(join(tmpdir(), "prospectus-lead-alert-"));
  const service = await IntakeService.open({
    directory,
    workspace: "test/prospectus",
    owner: "intake-queue",
    siteId: REAL_CONTACT_POLICY.siteId,
    formId: REAL_CONTACT_POLICY.formId,
    contactPolicy: REAL_CONTACT_POLICY,
    identityStore: new MemoryControls(),
    request: crm.request,
    now: () => new Date("2026-12-11T10:00:00Z"),
    log: () => undefined,
    spamScorer: scorerReturning(verdict),
    leadNotifier,
  });
  return {
    service,
    crm,
    close: async () => {
      await service.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

const recordingNotifier = () => {
  const requests: LeadAlertRequest[] = [];
  return { requests, notify: async (request: LeadAlertRequest) => void requests.push(request) };
};

test("a clean new demo lead raises one warning-grade alert linking to the prospect without an email", async () => {
  const notifier = recordingNotifier();
  const { service, close } = await openWithNotifier("clean", notifier.notify);
  try {
    await service.submit(submission());
    assert.equal(notifier.requests.length, 1);
    const [request] = notifier.requests;
    assert.equal(request.spamVerdict, "clean");
    assert.equal(request.inquiryKind, "demo");
    assert.equal(request.leadUrl, "https://prospectus.anth.us/pipeline/prsp-1");
    assert.doesNotMatch(JSON.stringify(request), /alex@example\.com/);
  } finally {
    await close();
  }
});

test("an uncertain new lead is still alerted, marked uncertain", async () => {
  const notifier = recordingNotifier();
  const { service, close } = await openWithNotifier("uncertain", notifier.notify);
  try {
    await service.submit(submission());
    assert.deepEqual(
      notifier.requests.map((request) => request.spamVerdict),
      ["uncertain"],
    );
  } finally {
    await close();
  }
});

test("likely spam raises no alert", async () => {
  const notifier = recordingNotifier();
  const { service, close } = await openWithNotifier("likely_spam", notifier.notify);
  try {
    await service.submit(submission());
    assert.equal(notifier.requests.length, 0);
  } finally {
    await close();
  }
});

test("replaying the same submission does not alert again", async () => {
  const notifier = recordingNotifier();
  const { service, close } = await openWithNotifier("clean", notifier.notify);
  try {
    const replayed = submission();
    await service.submit(replayed);
    await service.submit(replayed);
    assert.equal(notifier.requests.length, 1);
  } finally {
    await close();
  }
});

test("a later message from an existing prospect raises no second alert", async () => {
  const notifier = recordingNotifier();
  const { service, close } = await openWithNotifier("clean", notifier.notify);
  try {
    await service.submit(submission());
    await service.submit(submission({ message: "Following up with a second question about pricing." }));
    assert.equal(notifier.requests.length, 1);
  } finally {
    await close();
  }
});

test("a throwing notifier never blocks filing", async () => {
  const { service, crm, close } = await openWithNotifier("clean", async () => {
    throw new Error("lambda unavailable");
  });
  try {
    const reply = await service.submit(submission());
    assert.equal(reply.message, "Demo request received.");
    assert.equal(crm.records.size, 1);
  } finally {
    await close();
  }
});

test("a hanging notifier is abandoned after the timeout", async () => {
  const outcome = await deliverLeadAlertWithoutBlocking(
    () => new Promise<void>(() => undefined),
    {} as LeadAlertRequest,
    20,
  );
  assert.equal(outcome, "failed");
});

test("a rejected lead is skipped", () => {
  const inquiry = {
    id: "1",
    kind: "demo",
    name: "A",
    company: "",
    message: "m",
    received_at: "2026-12-11T10:00:00Z",
    spam_verdict: "clean",
  } as never;
  assert.equal(leadAlertFor(inquiry, "prsp-1", { lead_review: "rejected" }), null);
  assert.equal(leadAlertFor(inquiry, "prsp-1", { lead_review: { status: "rejected" } }), null);
  assert.notEqual(leadAlertFor(inquiry, "prsp-1", { lead_review: "accepted" }), null);
  assert.equal(leadReviewIsRejected(undefined), false);
});

test("the Lambda notifier invokes the function asynchronously and surfaces function errors", async () => {
  const sent: Record<string, unknown>[] = [];
  const notifier = lambdaLeadNotifier(
    { send: async (command) => (sent.push(command as Record<string, unknown>), {}) },
    "prospectus-lead-alerts",
    (input) => input,
  );
  await notifier({ inquiryId: "1" } as LeadAlertRequest);
  assert.equal(sent[0].InvocationType, "Event");
  assert.equal(sent[0].FunctionName, "prospectus-lead-alerts");
  const failing = lambdaLeadNotifier(
    { send: async () => ({ FunctionError: "Unhandled" }) },
    "x",
    (input) => input,
  );
  await assert.rejects(failing({} as LeadAlertRequest));
});
