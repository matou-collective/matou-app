import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import {
  createProject as apiCreate,
  listProjects as apiList,
  getProject as apiGet,
  updateProject as apiUpdate,
  deleteProject as apiDelete,
  linkProposalToProject as apiLink,
  assignProjectRole as apiAssignRole,
  listProjectContributions as apiListProjectContributions,
  archiveProject as apiArchive,
  submitProjectCompletion as apiSubmitCompletion,
  approveProjectCompletion as apiApproveCompletion,
  rejectProjectCompletion as apiRejectCompletion,
  addProjectComment as apiAddComment,
  listProjectComments as apiListComments,
  type Project,
  type ProjectComment,
  type CreateProjectRequest,
  type UpdateProjectRequest,
} from 'src/lib/api/projects';
import {
  getImplementationPlanForProject,
  signOffImplementationPlan,
  addMilestone as apiAddMilestone,
  createImplementationPlan as apiCreatePlan,
  archiveMilestone as apiArchiveMilestone,
  updateMilestone as apiUpdateMilestone,
  type ImplementationPlan,
  type AddMilestoneRequest,
  type CreateImplementationPlanRequest,
  type UpdateMilestoneRequest,
} from 'src/lib/api/implementationPlans';
import type { Contribution } from 'src/lib/api/contributions';
import { createLogger } from 'src/lib/logging';
import { signActionProof } from 'src/lib/keri/signProof';

const log = createLogger('ProjectsStore');

export const useProjectsStore = defineStore('projects', () => {
  const projects = ref<Project[]>([]);
  const currentProject = ref<Project | null>(null);
  const isLoading = ref(false);
  const error = ref<string | null>(null);

  // Keyed by project ID
  const implementationPlans = ref<Record<string, ImplementationPlan>>({});
  // Keyed by project ID
  const projectContributions = ref<Record<string, Contribution[]>>({});

  // Monotonic per-project sequence guarding against out-of-order plan fetches.
  // When a save handler and an SSE refresh both call fetchImplementationPlan,
  // a slower earlier response must not clobber a newer one (#751, symptom 2).
  const planFetchSeq = new Map<string, number>();

  const activeProjects = computed(() => projects.value.filter(p => p.status === 'active'));

  async function fetchProjects() {
    isLoading.value = true;
    error.value = null;
    try {
      const result = await apiList();
      projects.value = result.projects || [];
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to fetch projects';
      log.error('fetchProjects: %s', error.value);
    } finally {
      isLoading.value = false;
    }
  }

  async function fetchProject(id: string) {
    // Immediately swap to cached data or clear stale project from a previous navigation
    currentProject.value = projects.value.find(p => p.id === id) ?? null;
    isLoading.value = true;
    error.value = null;
    try {
      currentProject.value = await apiGet(id);
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to fetch project';
    } finally {
      isLoading.value = false;
    }
  }

  async function create(req: CreateProjectRequest) {
    error.value = null;
    try {
      const project = await apiCreate(req);
      projects.value.push(project);
      return project;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to create project';
      throw e;
    }
  }

  async function update(id: string, req: UpdateProjectRequest) {
    error.value = null;
    try {
      const updated = await apiUpdate(id, req);
      const idx = projects.value.findIndex(p => p.id === id);
      if (idx >= 0) projects.value[idx] = updated;
      if (currentProject.value?.id === id) currentProject.value = updated;
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Update failed';
      throw e;
    }
  }

  function _patchProject(updated: Project) {
    const idx = projects.value.findIndex(p => p.id === updated.id);
    if (idx >= 0) projects.value[idx] = updated;
    if (currentProject.value?.id === updated.id) currentProject.value = updated;
  }

  async function archive(id: string) {
    error.value = null;
    try {
      await apiArchive(id);
      const idx = projects.value.findIndex(p => p.id === id);
      if (idx >= 0) projects.value[idx] = { ...projects.value[idx], status: 'archived' };
      if (currentProject.value?.id === id) {
        currentProject.value = { ...currentProject.value, status: 'archived' };
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Archive failed';
      throw e;
    }
  }

  async function submitCompletion(id: string) {
    error.value = null;
    try {
      const updated = await apiSubmitCompletion(id);
      _patchProject(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Submit completion failed';
      throw e;
    }
  }

  async function approveCompletion(id: string) {
    error.value = null;
    try {
      // KERI-verifiable proof of the completion approval (issue #20).
      const proof = await signActionProof({ action: 'project_completion', subject: id, value: 'completed' });
      const updated = await apiApproveCompletion(id, proof ?? undefined);
      _patchProject(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Approve completion failed';
      throw e;
    }
  }

  async function rejectCompletion(id: string, reason: string) {
    error.value = null;
    try {
      const updated = await apiRejectCompletion(id, reason);
      _patchProject(updated);
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Reject completion failed';
      throw e;
    }
  }

  async function archiveMilestoneAction(projectId: string, milestoneId: string) {
    error.value = null;
    try {
      await apiArchiveMilestone(milestoneId);
      await fetchImplementationPlan(projectId);
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Archive milestone failed';
      throw e;
    }
  }

  async function updateMilestoneAction(projectId: string, milestoneId: string, req: UpdateMilestoneRequest) {
    error.value = null;
    try {
      await apiUpdateMilestone(milestoneId, req);
      await fetchImplementationPlan(projectId);
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Update milestone failed';
      throw e;
    }
  }

  async function remove(id: string) {
    error.value = null;
    try {
      await apiDelete(id);
      projects.value = projects.value.filter(p => p.id !== id);
      if (currentProject.value?.id === id) currentProject.value = null;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Delete failed';
      throw e;
    }
  }

  async function linkProposal(projectId: string, proposalId: string) {
    error.value = null;
    try {
      const updated = await apiLink(projectId, proposalId);
      const idx = projects.value.findIndex(p => p.id === projectId);
      if (idx >= 0) projects.value[idx] = updated;
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Link failed';
      throw e;
    }
  }

  async function fetchImplementationPlan(projectId: string) {
    error.value = null;
    const seq = (planFetchSeq.get(projectId) ?? 0) + 1;
    planFetchSeq.set(projectId, seq);
    try {
      const plan = await getImplementationPlanForProject(projectId);
      // Drop a stale response: a newer fetch for this project has started since
      // we began, so applying our (older) result would regress the UI.
      if (seq !== planFetchSeq.get(projectId)) {
        return plan;
      }
      if (plan) {
        implementationPlans.value = { ...implementationPlans.value, [projectId]: plan };
      }
      return plan;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to fetch plan';
      log.error('fetchImplementationPlan: %s', error.value);
      return null;
    }
  }

  async function createPlan(projectId: string, req: CreateImplementationPlanRequest) {
    error.value = null;
    try {
      const plan = await apiCreatePlan(req);
      implementationPlans.value = { ...implementationPlans.value, [projectId]: plan };
      return plan;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to create plan';
      throw e;
    }
  }

  async function addMilestone(planId: string, projectId: string, req: AddMilestoneRequest) {
    error.value = null;
    try {
      const updated = await apiAddMilestone(planId, req);
      implementationPlans.value = { ...implementationPlans.value, [projectId]: updated };
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to add milestone';
      throw e;
    }
  }

  async function signOffPlan(planId: string, projectId: string) {
    error.value = null;
    try {
      // KERI-verifiable proof of the plan sign-off (issue #20).
      const proof = await signActionProof({ action: 'plan_signoff', subject: planId, value: 'signed_off' });
      const updated = await signOffImplementationPlan(planId, proof ?? undefined);
      implementationPlans.value = { ...implementationPlans.value, [projectId]: updated };
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to sign off plan';
      throw e;
    }
  }

  async function assignRole(projectId: string, role: 'lead' | 'steward', userId: string) {
    error.value = null;
    try {
      const updated = await apiAssignRole(projectId, role, userId);
      const idx = projects.value.findIndex(p => p.id === projectId);
      if (idx >= 0) projects.value[idx] = updated;
      if (currentProject.value?.id === projectId) currentProject.value = updated;
      return updated;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Assign role failed';
      throw e;
    }
  }

  async function fetchProjectContributions(projectId: string) {
    error.value = null;
    try {
      const result = await apiListProjectContributions(projectId);
      projectContributions.value = {
        ...projectContributions.value,
        [projectId]: result.contributions || [],
      };
      return result.contributions || [];
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to fetch project contributions';
      log.error('fetchProjectContributions: %s', error.value);
      return [];
    }
  }

  // Optimistically patch a single contribution in the flat project-contributions
  // list (the collection the milestone compact cards and the detail dialog's
  // sub-list render from). Used by status actions whose authoritative response
  // we already hold, so the UI flips at once instead of waiting on a refetch
  // that can race a not-yet-consistent peer read. See #910.
  function patchContribution(updated: Contribution) {
    const projectId = updated.project_id;
    const list = projectId ? projectContributions.value[projectId] : undefined;
    if (!list) return;
    const idx = list.findIndex((c) => c.id === updated.id);
    if (idx < 0) return;
    const next = [...list];
    next[idx] = { ...next[idx]!, ...updated };
    projectContributions.value = {
      ...projectContributions.value,
      [projectId!]: next,
    };
  }

  const commentsByProject = ref<Record<string, ProjectComment[]>>({});

  async function fetchComments(projectId: string) {
    try {
      const result = await apiListComments(projectId);
      commentsByProject.value[projectId] = result.comments || [];
    } catch (e) {
      log.error('fetchComments failed: %s', e);
    }
  }

  async function addComment(projectId: string, userId: string, userName: string, text: string) {
    const comment = await apiAddComment(projectId, userId, userName, text);
    const existing = commentsByProject.value[projectId] ?? [];
    commentsByProject.value[projectId] = [...existing, comment];
    bumpCommentCount(projectId);
    return comment;
  }

  function bumpCommentCount(projectId: string, by = 1) {
    const idx = projects.value.findIndex((p) => p.id === projectId);
    if (idx >= 0) {
      const current = projects.value[idx]!.comment_count ?? 0;
      projects.value[idx] = { ...projects.value[idx]!, comment_count: current + by };
    }
    if (currentProject.value?.id === projectId) {
      const current = currentProject.value.comment_count ?? 0;
      currentProject.value = { ...currentProject.value, comment_count: current + by };
    }
  }

  function setCommentCount(projectId: string, count: number) {
    const idx = projects.value.findIndex((p) => p.id === projectId);
    if (idx >= 0) {
      projects.value[idx] = { ...projects.value[idx]!, comment_count: count };
    }
    if (currentProject.value?.id === projectId) {
      currentProject.value = { ...currentProject.value, comment_count: count };
    }
  }

  function liveCommentCount(projectId: string, fallback = 0): number {
    const p = projects.value.find((x) => x.id === projectId);
    if (p && typeof p.comment_count === 'number') return p.comment_count;
    if (currentProject.value?.id === projectId && typeof currentProject.value.comment_count === 'number') {
      return currentProject.value.comment_count;
    }
    return fallback;
  }

  return {
    projects,
    currentProject,
    isLoading,
    error,
    activeProjects,
    implementationPlans,
    projectContributions,
    patchContribution,
    fetchProjects,
    fetchProject,
    create,
    update,
    remove,
    linkProposal,
    fetchImplementationPlan,
    createPlan,
    addMilestone,
    signOffPlan,
    assignRole,
    fetchProjectContributions,
    archive,
    submitCompletion,
    approveCompletion,
    rejectCompletion,
    archiveMilestone: archiveMilestoneAction,
    updateMilestone: updateMilestoneAction,
    commentsByProject,
    fetchComments,
    addComment,
    bumpCommentCount,
    setCommentCount,
    liveCommentCount,
  };
});
