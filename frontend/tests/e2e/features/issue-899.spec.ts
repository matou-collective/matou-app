import { test, expect } from './fixtures';

// Feature (#899): archived projects are hidden from the default "All Projects"
// view. Previously the default ("All") filter only hid `completed` projects, so
// archived ones were listed inline alongside active work. Now the default view
// also excludes `archived`, and the section shows a small "x projects hidden"
// indicator counting them. The existing "Archived" filter pill still reveals
// them on demand.
//
// Identity is a self-asserted X-User-AID header in dev/test (the same harness
// issue-16/17/166 use); Playwright injects the dev token centrally, so the raw
// fetches below are authenticated.

const API = 'http://localhost:9080/api/v1';

async function adminAid(): Promise<string> {
  const res = await fetch(`${API}/identity`);
  const body = await res.json();
  if (!body?.aid) throw new Error(`admin backend has no identity: ${JSON.stringify(body)}`);
  return body.aid as string;
}

async function call(
  aid: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-User-AID': aid },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

test.describe('archived projects hidden from the "All" view (#899)', () => {
  test('archived project is hidden under "All" with a hidden-count indicator, and revealed by the "Archived" pill', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(120_000);
    const admin = await adminAid();
    const runTag = Date.now().toString(36);
    const title = `Archived project ${runTag} (#899)`;

    // Create a project, then archive it.
    const created = await call(admin, 'POST', '/projects', {
      title,
      description: 'Created then archived for the issue-899 feature spec.',
      created_by: admin,
    });
    const id = created.body?.id as string;
    expect(id, `project create: ${JSON.stringify(created.body)}`).toBeTruthy();
    expect(await (await call(admin, 'POST', `/projects/${id}/archive`)).status).not.toBe(403);

    // Open the Projects page.
    const enterBtn = adminPage.getByRole('button', { name: /enter community/i });
    await enterBtn.click({ timeout: 15_000 }).catch(() => {});
    await adminPage.getByRole('button', { name: 'Projects' }).first().click();

    const allSection = adminPage.locator('.all-projects-section');
    await expect(allSection).toBeVisible({ timeout: 30_000 });

    // Default "All" view: the archived project is NOT listed, and the
    // "x projects hidden" indicator is shown.
    await expect(allSection.locator('.filter-pill.active')).toHaveText('All');
    await expect(allSection.locator('.projects-list').getByText(title)).toHaveCount(0);
    await expect(allSection.locator('.hidden-indicator')).toContainText(/projects? hidden/);
    await snap(adminPage, 'all-view-archived-hidden');

    // The "Archived" pill reveals the archived project again.
    await allSection.getByRole('button', { name: 'Archived', exact: true }).click();
    await expect(allSection.locator('.projects-list').getByText(title)).toBeVisible({
      timeout: 15_000,
    });
    // On the Archived view nothing is hidden, so the indicator is gone.
    await expect(allSection.locator('.hidden-indicator')).toHaveCount(0);
    await snap(adminPage, 'archived-pill-reveals-project');
  });
});
