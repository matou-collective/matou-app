import { test, expect, Page } from './fixtures';
import { loginAs, jsonSessionHeaders } from '../utils/signed-auth';

// Feature (#924): a top-level contribution can be moved to another milestone
// from the contribution's OWN detail page — not only from the project-detail
// plan editor (#776). The standalone detail page's edit dialog now carries the
// milestone picker, and a changed milestone routes through the dedicated move
// endpoint. Sub-contributions follow their parent automatically, so moving the
// parent relocates the whole subtree.
//
// Seeding goes through the backend API as the admin (lead + steward): a project
// with a plan carrying two milestones and one contribution in the first. The
// move is driven through the UI on the contribution's detail page, and verified
// on the project page (the contribution now sits under the second milestone).

const API = 'http://localhost:9080/api/v1';

async function adminAid(): Promise<string> {
  const res = await fetch(`${API}/identity`);
  const body = await res.json();
  if (!body?.aid) throw new Error(`admin backend has no identity: ${JSON.stringify(body)}`);
  return body.aid as string;
}

async function api(aid: string, method: string, route: string, body?: unknown) {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: jsonSessionHeaders(aid),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} → ${res.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

// Project → plan → two milestones → one contribution in the first milestone.
// Returns the ids needed to drive the detail page and verify the move.
async function seedTwoMilestones(
  aid: string,
  projectTitle: string,
  m1Title: string,
  m2Title: string,
  contribTitle: string,
): Promise<{ projectId: string; contributionId: string }> {
  const proj = await api(aid, 'POST', '/projects', {
    title: projectTitle,
    description: 'Seeded by issue-924 feature spec.',
    created_by: aid,
  });
  const plan = await api(aid, 'POST', '/implementation-plans', {
    project_id: proj.id,
    total_budget: '100',
    project_lead: aid,
    project_steward_id: aid,
  });
  const afterM1 = await api(aid, 'POST', `/implementation-plans/${plan.id}/milestones`, {
    title: m1Title,
    duration: '1 week',
  });
  await api(aid, 'POST', `/implementation-plans/${plan.id}/milestones`, {
    title: m2Title,
    duration: '1 week',
  });
  const milestoneId = (afterM1.milestones ?? afterM1.Milestones)[0].milestone_id;

  const contrib = await api(aid, 'POST', '/contributions', {
    project_id: proj.id,
    milestone_id: milestoneId,
    title: contribTitle,
    description: 'Contribution to be moved from its own detail page.',
    contribution_type: 'task',
    priority: 'medium',
    created_by: aid,
    objectives: ['get moved'],
    deliverables: ['a detail-page edit'],
    acceptance_criteria: ['lands in the new milestone'],
  });
  return { projectId: proj.id, contributionId: contrib.id ?? contrib.contribution_id };
}

async function enterCommunity(page: Page) {
  await page
    .getByRole('button', { name: /enter community/i })
    .click({ timeout: 15_000 })
    .catch(() => {});
}

test.describe('move a contribution to another milestone from its detail page (#924)', () => {
  test('the contribution-detail edit dialog offers the milestone picker and moves the contribution', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(300_000);
    const aid = await adminAid();
    await loginAs(adminPage);

    const runTag = Date.now().toString(36);
    const projectTitle = `Detail Move Project ${runTag}`;
    const m1Title = `Milestone One ${runTag}`;
    const m2Title = `Milestone Two ${runTag}`;
    const contribTitle = `Movable from detail ${runTag}`;
    const { projectId, contributionId } = await seedTwoMilestones(
      aid,
      projectTitle,
      m1Title,
      m2Title,
      contribTitle,
    );

    // Go straight to the contribution's own detail page.
    await adminPage.goto(`/dashboard/contributions/${contributionId}`);
    await enterCommunity(adminPage);
    await expect(adminPage.getByText(contribTitle)).toBeVisible({ timeout: 30_000 });
    await snap(adminPage, 'contribution-detail-before-move');

    // Open the edit dialog from the detail page.
    await adminPage.locator('.title-edit-btn').first().click();
    const dialog = adminPage.locator('.contribution-dialog');
    await expect(dialog).toBeVisible();

    // The milestone picker — previously absent on this surface — is present and
    // shows the current (first) milestone.
    const milestoneSelect = dialog.locator('.q-select').filter({ hasText: m1Title }).first();
    await expect(milestoneSelect).toBeVisible();
    await snap(adminPage, 'detail-edit-dialog-shows-milestone-picker');

    // Pick the second milestone and save.
    await milestoneSelect.click();
    await adminPage.locator('.q-menu .q-item', { hasText: m2Title }).click();
    await snap(adminPage, 'detail-milestone-picker-set-to-two');
    await dialog.getByRole('button', { name: 'Save Changes' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    // Verify on the project page: the contribution now sits under the second
    // milestone and is gone from the first.
    await adminPage.goto(`/dashboard/projects/${projectId}`);
    await enterCommunity(adminPage);
    const m1Card = adminPage.locator('.milestone-card', { hasText: m1Title });
    const m2Card = adminPage.locator('.milestone-card', { hasText: m2Title });
    await expect(m2Card.locator('.compact-title', { hasText: contribTitle })).toBeVisible({
      timeout: 30_000,
    });
    await expect(m1Card.locator('.compact-title', { hasText: contribTitle })).toHaveCount(0);
    await snap(adminPage, 'moved-to-milestone-two-via-detail-page');
  });
});
