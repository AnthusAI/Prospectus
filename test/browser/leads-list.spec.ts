import { expect, test, type Page } from "@playwright/test";

const TOTAL_LEADS = 250;
const PAGE_SIZE = 100;

const configuration = {
  actor_id: "synthetic-operator",
  initial_status: "new",
  types: ["prospect"],
  statuses: [
    { key: "new", name: "New", category: "To do", semantic_category: "todo" },
    { key: "customer", name: "Customer", category: "In progress", semantic_category: "in_progress" },
    { key: "lost", name: "Closed", category: "Done", semantic_category: "done" },
  ],
  workflows: { default: { new: ["customer", "lost"], customer: ["lost"], lost: ["new"] } },
};

function stubbedLead(index: number, rejected: boolean) {
  const isCustomer = index % 5 === 0;
  return {
    revision: `revision-${index}`,
    issue: {
      id: `lead-${index}`,
      title: `Synthetic Lead ${index}`,
      type: "prospect",
      status: rejected ? "lost" : isCustomer ? "customer" : "new",
      labels: !isCustomer && index % 2 === 1 ? ["likely-spam"] : [],
      custom: {
        company: `Example Company ${index}`,
        ...(rejected ? { lead_review: { status: "rejected" } } : {}),
        inquiries: isCustomer
          ? []
          : [{ id: `inquiry-${index}`, kind: "demo", received_at: "2026-12-01T10:00:00.000Z" }],
      },
    },
  };
}

async function openLeadsWithStubbedApi(page: Page, rejected: boolean, total = TOTAL_LEADS) {
  const everyLead = Array.from({ length: total }, (_, index) => stubbedLead(index, rejected));
  const deletedIds: string[] = [];
  await page.route("**/api/config", (route) => route.fulfill({ json: configuration }));
  await page.route("**/api/issues?**", async (route) => {
    const url = new URL(route.request().url());
    const offset = Number(url.searchParams.get("cursor") ?? 0);
    const nextOffset = offset + PAGE_SIZE;
    await route.fulfill({
      json: {
        issues: everyLead.slice(offset, nextOffset),
        next_cursor: nextOffset < everyLead.length ? String(nextOffset) : null,
      },
    });
  });
  await page.route("**/api/issues/*", async (route) => {
    if (route.request().method() === "DELETE") {
      deletedIds.push(decodeURIComponent(route.request().url().split("/").pop()!));
      await route.fulfill({ json: {} });
      return;
    }
    await route.fallback();
  });
  await page.goto("/leads");
  await page.getByLabel("Local access token").fill("synthetic-token");
  await page.getByRole("button", { name: "Open local workspace" }).click();
  return deletedIds;
}

test("the leads list loads every page, counts exactly and reads customers as accepted", async ({ page }) => {
  await openLeadsWithStubbedApi(page, false);
  const filters = page.getByRole("group", { name: "Review filter" });
  await expect(filters.getByRole("button", { name: "All (250)" })).toBeVisible();
  await expect(filters.getByRole("button", { name: "Needs review (200)" })).toBeVisible();
  await expect(filters.getByRole("button", { name: "Accepted (50)" })).toBeVisible();
  await page.getByRole("button", { name: "Select all likely spam" }).click();
  await expect(page.getByRole("button", { name: "Reject selected (100)" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Load more/ })).toHaveCount(0);
});

test("bulk actions wait for loading to finish", async ({ page }) => {
  const everyLead = Array.from({ length: TOTAL_LEADS }, (_, index) => stubbedLead(index, false));
  await page.route("**/api/config", (route) => route.fulfill({ json: configuration }));
  await page.route("**/api/issues?**", async (route) => {
    const offset = Number(new URL(route.request().url()).searchParams.get("cursor") ?? 0);
    if (offset > 0) await new Promise((resolve) => setTimeout(resolve, 1500));
    const nextOffset = offset + PAGE_SIZE;
    await route.fulfill({
      json: {
        issues: everyLead.slice(offset, nextOffset),
        next_cursor: nextOffset < everyLead.length ? String(nextOffset) : null,
      },
    });
  });
  await page.goto("/leads");
  await page.getByLabel("Local access token").fill("synthetic-token");
  await page.getByRole("button", { name: "Open local workspace" }).click();
  await expect(page.getByText(/Loading leads… \d+ so far/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Select all likely spam" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Select all shown" })).toBeDisabled();
  await expect(page.getByText(/Loading leads… \d+ so far/)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Select all likely spam" })).toBeEnabled();
});

test("deleting more than ten rejected leads requires typing the count", async ({ page }) => {
  const deletedIds = await openLeadsWithStubbedApi(page, true, 12);
  await page.getByRole("button", { name: "Rejected (12)" }).click();
  await page.getByRole("button", { name: "Select all shown" }).click();
  await page.getByRole("button", { name: "Delete forever (12)" }).click();
  const confirmation = page.getByRole("form", { name: "Confirm delete forever" });
  const confirmButton = confirmation.getByRole("button", { name: "Delete 12 leads forever" });
  await expect(confirmButton).toBeDisabled();
  await confirmation.getByRole("textbox").fill("11");
  await expect(confirmButton).toBeDisabled();
  await confirmation.getByRole("textbox").fill("12");
  await expect(confirmButton).toBeEnabled();
  await confirmButton.click();
  await expect.poll(() => deletedIds.length).toBe(12);
});
