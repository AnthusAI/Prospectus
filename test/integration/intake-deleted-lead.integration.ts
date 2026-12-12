import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { IntakeError, IntakeService, type IntakeOptions } from "../../server/intake";
import { FileControlStore } from "../../server/control-store";
import type { IssueRecord } from "../../src/client";

test("real Kanbus persistence: a person whose prospect was deleted can write again", async () => {
  const directory = await mkdtemp(join(tmpdir(), "prospectus-deleted-lead-"));
  const root = join(directory, "kanbus");
  await mkdir(join(root, "project/issues"), { recursive: true });
  await mkdir(join(root, "project/events"), { recursive: true });
  await writeFile(join(root, ".kanbus.yml"), await readFile("config/prospectus.kanbus.yml"));
  const token = randomBytes(32).toString("hex");
  const child = spawn(
    resolve(process.env.KANBUS_API_BINARY ?? ".build/target/release/kanbus-api-local"),
    [],
    {
      env: {
        ...process.env,
        KANBUS_BACKEND: "file",
        KANBUS_ROOT: root,
        KANBUS_TENANT: "test",
        KANBUS_PROJECT: "prospectus",
        KANBUS_PORT: "0",
        KANBUS_LOCAL_TOKEN: token,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  const workers: IntakeService[] = [];
  try {
    const api = await new Promise<string>((resolveApi, reject) => {
      const timeout = setTimeout(() => reject(new Error("Real Kanbus API did not start")), 30000);
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Real Kanbus API exited before readiness")));
      let readiness = "";
      child.stderr.on("data", (data: Buffer) => {
        readiness += data.toString();
        const match = readiness.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) {
          clearTimeout(timeout);
          resolveApi(`${match[0]}/test/prospectus/api`);
        }
      });
    });
    const authorizedFetch = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(`${api}${path}`, { ...init, headers });
    };
    const request: IntakeOptions["request"] = async (path, init = {}) => {
      const response = await authorizedFetch(path, init);
      if (!response.ok) {
        const failure = (await response.json()) as { error?: string };
        throw new IntakeError(response.status, "Private API rejected the operation", failure.error);
      }
      return response.json();
    };
    const sharedIdentityStore = new FileControlStore(join(directory, "shared-identity"));
    const openWorker = async (name: string) => {
      const worker = await IntakeService.open({
        directory: join(directory, `intake-${name}`),
        workspace: "test/prospectus",
        owner: "local-member",
        siteId: "prospectus-web-review",
        formId: "demo-v1",
        request,
        identityStore: sharedIdentityStore,
        now: () => new Date("2026-10-16T10:00:00Z"),
      });
      workers.push(worker);
      return worker;
    };
    const inquiry = (message: string) => ({
      submission_id: randomUUID(),
      name: "Alex Example",
      email: "returning@example.invalid",
      company: "Example Studio",
      message,
      website: "",
      notice_version: "synthetic-demo-v1",
      marketing_opt_in: false,
      page_path: "/request-demo",
      campaign: { utm_source: "review" },
    });
    const listProspects = async () =>
      ((await request("/issues?type=prospect")) as { issues: IssueRecord[] }).issues;

    const firstWorker = await openWorker("first");
    await firstWorker.submit(inquiry("Before deletion"));
    const [original] = await listProspects();
    const deletion = await authorizedFetch(`/issues/${original.issue.id}`, {
      method: "DELETE",
      headers: { "If-Match": original.revision, "X-Operation-Id": randomUUID() },
    });
    assert.equal(deletion.ok, true);
    const readAfterDeletion = await authorizedFetch(`/issues/${original.issue.id}`);
    console.log(
      `Deleted prospect read: status ${readAfterDeletion.status}, body ${JSON.stringify(await readAfterDeletion.json())}`,
    );
    assert.equal(readAfterDeletion.status, 404);
    assert.equal((await listProspects()).length, 0);

    await Promise.all([
      firstWorker.submit(inquiry("After deletion, first simultaneous")),
      (await openWorker("second")).submit(inquiry("After deletion, second simultaneous")),
    ]);
    const prospects = await listProspects();
    assert.equal(prospects.length, 1);
    assert.notEqual(prospects[0].issue.id, original.issue.id);
    assert.equal(prospects[0].issue.custom!.contact_email, "returning@example.invalid");
    const storedMessages = (prospects[0].issue.custom!.inquiries as { message: string }[]).map(
      (stored) => stored.message,
    );
    assert.equal(storedMessages.includes("Before deletion"), false);
    assert.equal(storedMessages.length, 2);

    const laterWorker = await openWorker("later");
    await laterWorker.submit(inquiry("Later still"));
    const afterLater = await listProspects();
    assert.equal(afterLater.length, 1);
    assert.equal((afterLater[0].issue.custom!.inquiries as unknown[]).length, 3);
  } finally {
    await Promise.all(workers.map((worker) => worker.close()));
    child.kill("SIGTERM");
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) resolveExit();
      else child.once("exit", () => resolveExit());
    });
    await rm(directory, { recursive: true, force: true });
  }
});
