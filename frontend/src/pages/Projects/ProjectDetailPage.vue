<template>
  <div class="project-detail-page">
    <!-- Loading -->
    <div v-if="!project && !projectsStore.error" class="loading-state">
      <q-spinner-dots size="40px" color="primary" />
    </div>

    <template v-else-if="project">
      <!-- Back nav -->
      <div class="page-nav">
        <q-btn flat round icon="arrow_back" @click="router.push({ name: 'projects' })" />
        <span class="page-nav-label">Projects</span>
      </div>

      <!-- ── Project header ──────────────────────────────── -->
      <div class="project-header">
        <div class="project-header-main">
          <div class="header-badges">
            <span class="project-status-badge" :class="project.status">
              {{ formatStatus(project.status) }}
            </span>
          </div>

          <!-- Why is this project still "Created"? Shown to users (e.g. a
               project lead) who cannot sign off the plan themselves, so they
               know what activates the project and who to ask (#802). -->
          <div
            v-if="project.status === 'created' && !perms.canSignOffPlan.value"
            class="created-status-hint"
            data-testid="created-status-hint"
          >
            <Info class="created-status-hint-icon" />
            <span>
              This project becomes <strong>Active</strong> once its implementation plan is
              signed off. You don't have permission to sign off the plan — ask a
              <strong>Project Steward</strong>, <strong>Operations Steward</strong>, or
              <strong>Founding Member</strong> to sign it off and activate the project.
            </span>
          </div>

          <h1 class="project-title">{{ project.title }}</h1>
          <p class="project-description">{{ project.description }}</p>

          <!-- Meta facts (left) + Team chips (right) -->
          <div class="project-meta-row">
            <div class="project-meta-facts">
              <span v-if="project.budget" class="meta-fact">
                <DollarSign class="meta-fact-icon" />
                {{ project.budget }}
              </span>
              <span v-if="project.duration" class="meta-fact">
                <Clock class="meta-fact-icon" />
                {{ project.duration }}
              </span>
              <span v-if="project.start_date" class="meta-fact">
                <Calendar class="meta-fact-icon" />
                Start {{ formatDate(project.start_date) }}
              </span>
              <span v-if="project.end_date" class="meta-fact">
                <Calendar class="meta-fact-icon" />
                End {{ formatDate(project.end_date) }}
              </span>
            </div>

            <div class="team-row">
              <component
                :is="perms.canAssignRoles.value ? 'button' : 'div'"
                v-if="project.project_lead_id"
                class="team-chip lead"
                :class="{ clickable: perms.canAssignRoles.value }"
                :type="perms.canAssignRoles.value ? 'button' : undefined"
                @click="perms.canAssignRoles.value && openAssignRole('lead')"
              >
                <Shield class="team-icon" />
                <span>Project Lead</span>
                <strong>{{ resolvedLeadName }}</strong>
                <Pencil v-if="perms.canAssignRoles.value" class="team-edit-icon" />
                <q-tooltip v-if="perms.canAssignRoles.value">Change project lead</q-tooltip>
              </component>
              <button
                v-else-if="perms.canAssignRoles.value"
                class="assign-chip"
                @click="openAssignRole('lead')"
              >
                <UserPlus class="team-icon" />
                Assign Lead
              </button>

              <component
                :is="perms.canAssignRoles.value ? 'button' : 'div'"
                v-if="project.project_steward_id"
                class="team-chip steward"
                :class="{ clickable: perms.canAssignRoles.value }"
                :type="perms.canAssignRoles.value ? 'button' : undefined"
                @click="perms.canAssignRoles.value && openAssignRole('steward')"
              >
                <Users class="team-icon" />
                <span>Project Steward</span>
                <strong>{{ resolvedStewardName }}</strong>
                <Pencil v-if="perms.canAssignRoles.value" class="team-edit-icon" />
                <q-tooltip v-if="perms.canAssignRoles.value">Change project steward</q-tooltip>
              </component>
              <button
                v-else-if="perms.canAssignRoles.value"
                class="assign-chip"
                @click="openAssignRole('steward')"
              >
                <UserPlus class="team-icon" />
                Assign Steward
              </button>
            </div>
          </div>
        </div>
        <div class="project-header-actions">
          <q-btn flat no-caps icon="link" label="Copy Link" @click="copyLink" />
          <q-btn
            v-if="perms.canEditProject.value"
            flat
            no-caps
            icon="edit"
            label="Edit"
            @click="showEditDialog = true"
          />
        </div>
      </div>

      <!-- ── Linked Proposals ───────────────────────────── -->
      <div v-if="linkedProposals.length > 0" class="content-section">
        <h3 class="section-title">
          <Vote class="section-icon" />
          Linked Proposals
        </h3>
        <div class="proposals-list">
          <div
            v-for="p in linkedProposals"
            :key="p.id"
            class="proposal-row"
            @click="router.push({ name: 'proposal-detail', params: { id: p.id } })"
          >
            <span class="proposal-title">{{ p.title }}</span>
            <span class="proposal-status-badge" :class="p.status">{{ formatStatus(p.status) }}</span>
            <ChevronRight class="row-arrow" />
          </div>
        </div>
      </div>

      <!-- ── Project Completion ────────────────────────── -->
      <ProjectCompletionSection
        v-if="project.status === 'active' || project.status === 'pending_completion' || project.status === 'completed'"
        :project="project"
        :contributions="allProjectContributions"
        :can-submit="perms.canSubmitProjectCompletion.value"
        :can-approve="perms.canApproveProjectCompletion.value"
        @submit="onSubmitCompletion"
        @approve="onApproveCompletion"
        @reject="onRejectCompletion"
      />

      <!-- ── Implementation Plan ───────────────────────── -->
      <div class="content-section">
        <div class="section-header">
          <h3 class="section-title">
            <ClipboardList class="section-icon" />
            Implementation Plan
            <span v-if="implementationPlan?.signed_off" class="signed-off-badge">
              <CheckCircle class="signed-off-icon" />
              Signed Off
            </span>
          </h3>
          <div class="section-actions">
            <q-btn
              v-if="perms.canSignOffPlan.value && implementationPlan && !implementationPlan.signed_off && canSignOffPlan"
              flat
              no-caps
              label="Sign Off Plan"
              color="positive"
              icon="check_circle"
              :loading="signingOffPlan"
              @click="handleSignOffPlan"
            />
            <q-btn
              v-if="perms.canAddMilestones.value"
              flat
              no-caps
              icon="add"
              label="Add Milestone"
              color="primary"
              @click="showAddMilestoneDialog = true"
            />
          </div>
        </div>

        <!-- No milestones yet -->
        <div v-if="milestones.length === 0" class="empty-plan">
          <Clock class="empty-icon" />
          <span>No milestones yet</span>
          <span class="empty-hint">Create your first milestone to begin planning the implementation</span>
          <q-btn
            v-if="perms.canAddMilestones.value"
            outline
            no-caps
            icon="add"
            label="Create First Milestone"
            @click="showAddMilestoneDialog = true"
          />
        </div>

        <!-- Has milestones -->
        <template v-if="implementationPlan">
          <!-- Confirmation progress + first-time sign-off (hidden once the plan
               has been signed off before — re-sign-off uses its own banner). -->
          <div
            v-if="!implementationPlan.signed_off && !planWasModified && planContributions.length > 0"
            class="sign-off-banner"
            :class="{ ready: allContributionsConfirmed }"
          >
            <CheckCircle class="banner-icon" />
            <div class="banner-body">
              <div class="banner-title">
                <span v-if="allContributionsConfirmed">All contributions confirmed — plan is ready for sign-off</span>
                <span v-else>Confirmation Progress — {{ confirmedCount }}/{{ planContributions.length }} confirmed</span>
              </div>
              <q-linear-progress
                :value="confirmationProgress"
                color="primary"
                class="progress-bar"
              />
            </div>
            <q-btn
              v-if="perms.canSignOffPlan.value"
              no-caps
              color="primary"
              label="Sign Off Plan"
              class="q-ml-auto"
              :loading="signingOffPlan"
              @click="handleSignOffPlan"
            />
          </div>

          <!-- Plan-modified banner (was signed off, then a milestone or contribution was edited/archived) -->
          <div v-if="planWasModified" class="plan-modified-banner">
            <AlertCircle class="banner-icon" />
            <div class="banner-content">
              <div class="banner-title">Plan modified — re-signoff required</div>
              <div class="banner-subtitle">
                A milestone or contribution was changed since the plan was last signed off.
                Contributions cannot be signed off until the plan is re-signed.
                <span v-if="implementationPlan.signed_off_by">
                  Last signed off by {{ signedOffByLabel }}<span v-if="implementationPlan.signed_off_at"> on {{ formatDate(implementationPlan.signed_off_at) }}</span>.
                </span>
              </div>
              <div class="banner-actions">
                <q-btn
                  v-if="implementationPlan.change_log?.length"
                  outline
                  no-caps
                  color="primary"
                  icon="visibility"
                  :label="showChangesActive ? 'Hide changes' : 'Show changes'"
                  @click="showChangesActive = !showChangesActive"
                />
                <q-btn
                  v-if="perms.canSignOffPlan.value"
                  no-caps
                  color="primary"
                  label="Re-Sign Off Plan"
                  :loading="signingOffPlan"
                  @click="handleSignOffPlan"
                />
              </div>
            </div>
          </div>

          <!-- Milestones -->
          <div v-if="milestones.length === 0" class="empty-milestones">
            <Clock class="empty-icon" />
            <span>No milestones yet.</span>
          </div>

          <PlanChangesRedline
            v-else-if="showChangesActive && implementationPlan.change_log?.length"
            :milestones="milestones"
            :change-log="implementationPlan.change_log"
            :contributions="allProjectContributions"
          />

          <div v-else class="milestones-list">
            <MilestoneCard
              v-for="(milestone, idx) in milestones"
              :key="milestone.milestone_id"
              :milestone="milestone"
              :milestone-number="idx + 1"
              :project-id="project.id"
              :can-edit="perms.canAddMilestones.value"
              :can-confirm="perms.canConfirmContribution.value"
              :can-reorder="perms.canReorderContributions.value"
              :is-plan-signed-off="implementationPlan.signed_off"
              :user-role="currentUserRole"
              :current-user-id="currentUserId"
              :all-contributions="allProjectContributions"
              @create-contribution="handleCreateContribution"
              @update-contribution="handleContributionUpdate"
              @view-contribution="handleViewContribution"
              @create-child-contribution="handleCreateChildContribution"
              @assign-contribution="handleAssignContribution"
              @edit-milestone="openEditMilestone"
              @archive-milestone="confirmArchiveMilestone"
              @edit-contribution="openEditContribution"
              @archive-contribution="confirmArchiveContribution"
              @reorder-contributions="handleReorderContributions"
            />
          </div>

          <!-- Unassigned contributions holding area (#777): work captured in
               the plan draft but not yet placed in a milestone. -->
          <div
            v-if="unassignedPlanContributions.length > 0 || perms.canAddMilestones.value"
            class="unassigned-section"
          >
            <div class="unassigned-header">
              <span class="unassigned-title">Not yet in a milestone</span>
              <span v-if="unassignedPlanContributions.length > 0" class="unassigned-count">
                {{ unassignedPlanContributions.length }}
              </span>
            </div>
            <p class="unassigned-hint">
              A place to capture contributions while drafting the plan, before
              you've decided which milestone they belong to.
            </p>

            <div v-if="unassignedPlanContributions.length > 0" class="contributions-list">
              <ContributionCardCompact
                v-for="contribution in unassignedPlanContributions"
                :key="contribution.id"
                :contribution="contribution"
                :can-confirm="perms.canConfirmContribution.value"
                :can-edit="perms.canAddMilestones.value"
                :is-plan-signed-off="implementationPlan.signed_off"
                :user-role="currentUserRole"
                :current-user-id="currentUserId"
                :all-contributions="allProjectContributions"
                @update="handleContributionUpdate"
                @view-detail="handleViewContribution"
                @create-child="handleCreateChildContribution"
                @assign="handleAssignContribution"
                @edit="openEditContribution"
                @archive="confirmArchiveContribution"
              />
            </div>

            <div v-if="perms.canAddMilestones.value" class="add-contribution-row">
              <button class="add-contribution-btn" @click="handleCreateUnassignedContribution">
                <Plus class="add-icon" />
                Add Contribution
              </button>
            </div>
          </div>

          <!-- Archived contributions (#846): archiving can be undone by whoever
               may archive. Restoring a parent also brings back the
               sub-contributions archived with it. -->
          <div
            v-if="archivedContributions.length > 0 && perms.canArchiveContribution.value"
            class="archived-section"
            data-testid="archived-contributions"
          >
            <div
              class="unassigned-header archived-header"
              data-testid="archived-contributions-toggle"
              role="button"
              tabindex="0"
              :aria-expanded="archivedExpanded"
              @click="archivedExpanded = !archivedExpanded"
              @keydown.enter.prevent="archivedExpanded = !archivedExpanded"
              @keydown.space.prevent="archivedExpanded = !archivedExpanded"
            >
              <span class="unassigned-title">Archived contributions</span>
              <span class="unassigned-count">{{ archivedContributions.length }}</span>
              <ChevronDown
                class="archived-expand-icon"
                :class="{ rotated: archivedExpanded }"
              />
            </div>
            <ul v-if="archivedExpanded" class="archived-list" data-testid="archived-list">
              <li
                v-for="c in archivedContributions"
                :key="c.id"
                class="archived-row"
                data-testid="archived-contribution-row"
              >
                <span class="archived-row-title">{{ c.title }}</span>
                <q-btn
                  flat
                  no-caps
                  dense
                  color="primary"
                  icon="restore"
                  label="Restore"
                  data-testid="restore-contribution"
                  :loading="restoringContributionId === c.id"
                  :disable="restoringContributionId !== null"
                  @click="doRestoreContribution(c)"
                />
              </li>
            </ul>
          </div>
        </template>
      </div>

      <!-- ── Discussion ─────────────────────────────────── -->
      <div class="content-section">
        <h3 class="section-title row items-center q-gutter-sm">
          <q-icon name="chat" size="20px" />
          <span>Discussion ({{ projectComments.length }})</span>
        </h3>
        <div v-if="projectComments.length === 0" class="empty-discussion">
          No comments yet. Be the first to share your thoughts!
        </div>
        <div v-else class="comments-list">
          <div
            v-for="c in projectComments"
            :key="c.id"
            class="comment-row"
            :class="{ 'comment-row--mine': c.user_id === currentUserId }"
          >
            <div
              class="comment-card"
              :class="{ 'comment-card--mine': c.user_id === currentUserId }"
            >
              <div class="comment-header">
                <UserAvatar :aid="c.user_id" :name="commentDisplayName(c) ?? undefined" :size="24" />
                <span class="comment-author">{{ commentDisplayName(c) }}</span>
                <span class="comment-time">&middot; {{ new Date(c.created_at).toLocaleString() }}</span>
              </div>
              <p class="comment-text">{{ c.text }}</p>
            </div>
          </div>
        </div>
        <div class="comment-input-row">
          <q-input
            v-model="newComment"
            placeholder="Add your comment..."
            type="textarea"
            outlined
            autogrow
            dense
            class="col"
            @keydown.ctrl.enter.prevent="submitComment"
            @keydown.meta.enter.prevent="submitComment"
          />
          <q-btn
            flat
            round
            icon="send"
            color="primary"
            :disable="!newComment.trim() || sendingComment"
            @click="submitComment"
          />
        </div>
      </div>
    </template>

    <!-- Not found -->
    <div v-else class="empty-state">
      <h3>Project not found</h3>
      <q-btn flat no-caps label="Back to Projects" @click="router.push({ name: 'projects' })" />
    </div>

    <!-- Edit dialog -->
    <ProjectForm
      v-model="showEditDialog"
      :project="project"
      :is-submitting="isSubmitting"
      :submit-error="submitError"
      :available-proposals="proposalsStore.proposals"
      :linking="linking"
      :can-delete="perms.canArchiveProject.value"
      @submit="handleEditSubmit"
      @link-proposal="handleLinkProposal"
      @delete="onDeleteRequested"
    />

    <!-- Destroy project confirm -->
    <ConfirmDestroyDialog
      v-model="showDestroy"
      title="Archive Project"
      :entity-label="project?.title ?? ''"
      :cascade-summary="cascadeSummary"
      :loading="archivingProject"
      @confirm="confirmDestroy"
    />

    <!-- Create plan dialog -->
    <q-dialog v-model="showCreatePlanDialog">
      <q-card style="min-width: 480px">
        <q-card-section class="row items-center q-pb-none">
          <div class="text-h6">Create Implementation Plan</div>
          <q-space />
          <q-btn icon="close" flat round dense v-close-popup />
        </q-card-section>
        <q-card-section class="q-gutter-md">
          <q-input v-model="newPlan.total_budget" label="Total Budget" outlined placeholder="e.g. $50,000" />
          <q-input v-model="newPlan.project_lead" label="Project Lead ID" outlined placeholder="Lead AID" />
          <q-input v-model="newPlan.project_steward_id" label="Project Steward ID" outlined placeholder="Steward AID" />
        </q-card-section>
        <div class="create-plan-actions q-px-md q-pb-md">
          <q-btn no-caps label="Create Plan" color="primary" class="create-plan-btn" :loading="creatingPlan" @click="handleCreatePlan" />
          <q-btn outline no-caps label="Cancel" color="primary" class="create-plan-btn" v-close-popup />
        </div>
      </q-card>
    </q-dialog>

    <!-- Add / Edit milestone dialog -->
    <MilestoneFormDialog
      v-model="showAddMilestoneDialog"
      :project-id="project?.id ?? ''"
      :implementation-plan-id="implementationPlan?.id ?? ''"
      :milestone="editingMilestone"
      :is-submitting="addingMilestone"
      :can-delete="perms.canArchiveMilestone.value"
      @submit="handleAddMilestone"
      @delete="onDeleteMilestoneFromForm"
    />

    <!-- Archive milestone confirm -->
    <ConfirmArchiveDialog
      v-model="showArchiveMilestone"
      title="Archive Milestone"
      :message="milestoneArchiveMessage"
      :loading="archivingMilestoneLoading"
      @confirm="doArchiveMilestone"
    />

    <!-- Assign role dialog -->
    <AssignRoleDialog
      v-model="showAssignRoleDialog"
      :role="assignRoleTarget"
      :members="communityMembers"
      :is-submitting="assigningRole"
      @assign="handleAssignRole"
    />

    <!-- Create contribution dialog -->
    <CreateContributionDialog
      v-model="showCreateContributionDialog"
      :project-id="project?.id ?? ''"
      :milestone-id="createContributionMilestoneId"
      :is-submitting="creatingContribution"
      @submit="handleCreateContributionSubmit"
    />

    <!-- Create sub-contribution dialog -->
    <CreateContributionDialog
      v-model="showCreateSubDialog"
      :project-id="project?.id ?? ''"
      :parent-contribution-id="createSubParentId"
      :parent-assigned-contributor-id="createSubParentContributor"
      :is-submitting="creatingContribution"
      @submit="handleCreateSubContributionSubmit"
    />

    <!-- Contribution detail dialog -->
    <ContributionDetailDialog
      v-if="viewingContribution"
      v-model="showContributionDetail"
      :contribution="viewingContribution"
      :user-role="currentUserRole"
      :current-user-id="currentUserId"
      :current-user-name="currentUserName"
      :all-contributions="allProjectContributions"
      :is-plan-signed-off="implementationPlan?.signed_off ?? false"
      :can-archive="perms.canArchiveContribution.value"
      @update="handleContributionUpdate"
      @create-child-contribution="handleCreateChildContribution"
      @edit-contribution="onEditContributionFromDialog"
      @edit-sub-contribution="openEditContribution"
      @archive-contribution="onArchiveContributionFromDialog"
      @archive-sub-contribution="confirmArchiveContribution"
    />

    <!-- Assign contribution dialog -->
    <q-dialog v-model="showAssignDialog">
      <q-card class="assign-dialog">
        <q-card-section class="row items-center q-pb-none">
          <div class="text-h6">Assign Contribution</div>
          <q-space />
          <q-btn icon="close" flat round dense v-close-popup />
        </q-card-section>

        <q-card-section v-if="assignTarget" class="assign-body">
          <!-- Registered interest members -->
          <div v-if="assignTarget.interested_contributors?.length" class="assign-section">
            <div class="assign-section-label">Registered Interest</div>
            <div
              v-for="ic in assignTarget.interested_contributors"
              :key="ic.user_id"
              class="assign-member-row"
              :class="{ selected: assignSelectedMember === ic.user_id }"
              @click="selectMember(ic.user_id, ic.user_name)"
            >
              <div>
                <div class="assign-member-name">{{ ic.user_name || ic.user_id.slice(0, 12) + '...' }}</div>
                <div v-if="ic.interest_note" class="assign-member-note">{{ ic.interest_note }}</div>
              </div>
              <q-icon v-if="assignSelectedMember === ic.user_id" name="check_circle" color="primary" size="18px" />
            </div>
          </div>

          <!-- Mode selection: Group or Member -->
          <div class="assign-section">
            <div class="assign-section-label">Assign to</div>
            <div class="assign-mode-row">
              <button
                class="assign-mode-card"
                :class="{ active: assignMode === 'group' }"
                @click="assignMode = 'group'; assignSelectedMember = null; assignSelectedMemberName = null"
              >
                <q-icon name="groups" size="20px" />
                <span>Group</span>
              </button>
              <button
                class="assign-mode-card"
                :class="{ active: assignMode === 'member' }"
                @click="assignMode = 'member'; assignSelectedGroup = null"
              >
                <q-icon name="person" size="20px" />
                <span>Member</span>
              </button>
            </div>
          </div>

          <!-- Group list -->
          <div v-if="assignMode === 'group'" class="assign-section">
            <div
              v-for="g in assignGroupOptions"
              :key="g.value"
              class="assign-member-row"
              :class="{ selected: assignSelectedGroup === g.value }"
              @click="assignSelectedGroup = g.value"
            >
              <div class="assign-member-name">{{ g.label }}</div>
              <q-icon v-if="assignSelectedGroup === g.value" name="check_circle" color="primary" size="18px" />
            </div>
          </div>

          <!-- Member search + list -->
          <div v-if="assignMode === 'member'" class="assign-section">
            <MemberPicker
              :model-value="assignSelectedMember ?? ''"
              :members="communityMembers"
              @update:model-value="(id: string) => { assignSelectedMember = id || null; }"
              @select="(m: { id: string; name: string }) => { assignSelectedMemberName = m.name; }"
            />
          </div>
        </q-card-section>

        <div class="assign-actions q-px-md q-pb-md">
          <q-btn
            no-caps
            label="Assign"
            color="primary"
            class="assign-action-btn"
            :disable="!canSubmitAssign"
            :loading="assigningContribution"
            @click="submitAssign"
          />
          <q-btn outline no-caps label="Cancel" color="primary" class="assign-action-btn" v-close-popup />
        </div>
      </q-card>
    </q-dialog>

    <!-- Edit contribution dialog (same form as Create) -->
    <!-- eslint-disable-next-line @typescript-eslint/no-explicit-any -->
    <CreateContributionDialog
      v-model="showContribForm"
      :project-id="editingContribution?.project_id ?? project?.id ?? ''"
      :milestone-id="editingContribution?.milestone_id"
      :milestones="milestones"
      :can-move-milestone="perms.canReorderContributions.value"
      :editing="true"
      :contribution="(editingContribution as any)"
      :can-offer="perms.isLead.value || perms.isSteward.value"
      :can-unassign="perms.isLead.value || perms.isSteward.value"
      :can-delete="perms.canArchiveContribution.value"
      @update="onContributionSave"
      @assignment-changed="handleContributionUpdate"
      @archive="onDeleteContributionFromForm"
    />

    <!-- Archive contribution confirm -->
    <ConfirmArchiveDialog
      v-model="showArchiveContrib"
      title="Archive Contribution"
      :message="contribArchiveMessage"
      :loading="archivingContribLoading"
      :confirm-disabled="archivingSubCount > 0 && !subContribChoice"
      @confirm="doArchiveContribution"
    >
      <q-option-group
        v-if="archivingSubCount > 0"
        v-model="subContribChoice"
        data-testid="archive-sub-choice"
        type="radio"
        :options="[
          { label: 'Archive all sub-contributions', value: 'archive' },
          { label: 'Keep them and promote them to top-level contributions in the same milestone', value: 'promote' },
        ]"
      />
    </ConfirmArchiveDialog>

    <!-- Sign-off plan confirm (only shown when unconfirmed contributions exist) -->
    <q-dialog v-model="showSignOffConfirm">
      <q-card style="min-width: 420px; max-width: 520px">
        <q-card-section class="row items-center q-pb-none">
          <div class="text-h6">Sign off with unconfirmed contributions?</div>
        </q-card-section>
        <q-card-section>
          <p class="text-body2" style="margin: 0">
            {{ signOffUnconfirmedCount }} of {{ planContributions.length }} contribution{{ planContributions.length === 1 ? '' : 's' }}
            {{ signOffUnconfirmedCount === 1 ? 'is' : 'are' }} not yet confirmed.
          </p>
          <p class="text-body2 q-mt-sm" style="margin: 8px 0 0">
            Sign-off unlocks assignment, but each contribution will still need to be confirmed by a project lead or steward before it can be assigned and completed.
          </p>
        </q-card-section>
        <div class="row q-gutter-sm q-px-md q-pb-md">
          <q-btn outline no-caps label="Cancel" color="primary" class="col" v-close-popup />
          <q-btn
            no-caps
            color="primary"
            label="Sign Off"
            class="col"
            :loading="signingOffPlan"
            @click="doSignOffPlan"
          />
        </div>
      </q-card>
    </q-dialog>

  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useQuasar } from 'quasar';
import {
  Shield,
  Users,
  UserPlus,
  Vote,
  ChevronRight,
  ChevronDown,
  ClipboardList,
  CheckCircle,
  Clock,
  AlertCircle,
  Calendar,
  DollarSign,
  Pencil,
  Plus,
  Info,
} from 'lucide-vue-next';
import { useProjectsStore } from 'stores/projects';
import { useCommentCursorsStore } from 'stores/commentCursors';
import { formatDate, formatDateTime } from 'src/lib/formatDate';
import { useProposalsStore } from 'stores/proposals';
import { useIdentityStore } from 'stores/identity';
import { useContributionsStore } from 'stores/contributions';
import { useProfilesStore } from 'stores/profiles';
import { useAppStore } from 'stores/app';
import { resolveAidDisplay } from 'src/lib/aidDisplay';
import type { Contribution, Milestone, CreateMilestoneRequest } from 'src/types/projects';
import type { CreateContributionRequest, UpdateContributionRequest } from 'src/lib/api/contributions';
import type { UpdateMilestoneRequest } from 'src/lib/api/implementationPlans';
import { useProjectPermissions } from 'src/composables/useProjectPermissions';
import { useContributionWorkflow } from 'src/composables/useContributionWorkflow';
import { useBackendEvents } from 'src/composables/useBackendEvents';
import ProjectForm from 'src/components/projects/ProjectForm.vue';
import MilestoneCard from 'src/components/projects/MilestoneCard.vue';
import { topLevelContributions, unassignedContributions } from 'src/lib/contributions/nesting';
import MilestoneFormDialog from 'src/components/projects/MilestoneFormDialog.vue';
import AssignRoleDialog from 'src/components/projects/AssignRoleDialog.vue';
import CreateContributionDialog from 'src/components/projects/CreateContributionDialog.vue';
import ContributionCardCompact from 'src/components/projects/ContributionCardCompact.vue';
import ContributionDetailDialog from 'src/components/projects/ContributionDetailDialog.vue';
import ConfirmDestroyDialog from 'src/components/common/ConfirmDestroyDialog.vue';
import ConfirmArchiveDialog from 'src/components/common/ConfirmArchiveDialog.vue';
import MemberPicker from 'src/components/common/MemberPicker.vue';
import ProjectCompletionSection from 'src/components/projects/ProjectCompletionSection.vue';
import UserAvatar from 'src/components/profiles/UserAvatar.vue';
import PlanChangesRedline from 'src/components/projects/PlanChangesRedline.vue';

const route = useRoute();
const router = useRouter();
const $q = useQuasar();
const projectsStore = useProjectsStore();
const commentCursorsStore = useCommentCursorsStore();
const proposalsStore = useProposalsStore();
const identityStore = useIdentityStore();
const contributionsStore = useContributionsStore();
const profilesStore = useProfilesStore();
const workflow = useContributionWorkflow();
// Community-admin tier only (Operations Steward / Founding Member) — the roles
// the backend grants a community-wide pass on project actions. Must NOT use the
// loose identityStore.isAdmin/isSteward, which also flips on for Technical /
// Financial / Cultural / Community Steward credentials: those do not confer
// community-wide project powers, so gating on them rendered Delete/Assign
// buttons the backend then refused (#749). Everyone else falls through to the
// per-project project_lead_id/project_steward_id match below.
const isCommunityAdmin = computed(() => identityStore.isCommunityAdmin);
const { lastEvent } = useBackendEvents();

// ── Current user context ─────────────────────────────────────────────────────

const currentUserId = computed(() => identityStore.aidPrefix ?? '');
const currentUserName = computed(() => {
  const id = currentUserId.value;
  if (!id) return '';
  const member = communityMembersList.value.find(m => m.id === id);
  return member?.name || '';
});
const currentUserRole = computed(() => {
  // Community admin (Operations Steward / Founding Member) gets the full admin
  // role on every project.
  if (isCommunityAdmin.value) return 'community_admin';
  const p = project.value;
  if (!p) return 'member';
  if (p.project_lead_id === currentUserId.value) return 'project_lead';
  if (p.project_steward_id === currentUserId.value) return 'project_steward';
  return 'member';
});

const currentUserRef = computed(() => ({
  id: currentUserId.value,
  name: '',
  role: currentUserRole.value,
}));

const project = computed(() => projectsStore.currentProject);
const perms = useProjectPermissions(project, currentUserRef);

// ── Local state ──────────────────────────────────────────────────────────────

const isSubmitting = ref(false);
const submitError = ref<string | null>(null);
const linking = ref(false);
const creatingPlan = ref(false);
const addingMilestone = ref(false);
const signingOffPlan = ref(false);
const assigningRole = ref(false);
const creatingContribution = ref(false);

const showEditDialog = ref(false);
const showCreatePlanDialog = ref(false);
const showAddMilestoneDialog = ref(false);
const showAssignRoleDialog = ref(false);
const showCreateContributionDialog = ref(false);
const showCreateSubDialog = ref(false);
const showContributionDetail = ref(false);

const assignRoleTarget = ref<'lead' | 'steward'>('lead');
const createContributionMilestoneId = ref<string | undefined>(undefined);
const createSubParentId = ref<string | undefined>(undefined);
const createSubParentContributor = computed<string | undefined>(() => {
  const pid = createSubParentId.value;
  if (!pid) return undefined;
  const parent = allProjectContributions.value.find(c => c.id === pid);
  return parent?.assigned_contributor_id ?? parent?.assigned_contributor ?? undefined;
});
const viewingContribution = ref<Contribution | null>(null);

// ── Project destroy state ────────────────────────────────────────────────────

const showDestroy = ref(false);
const archivingProject = ref(false);

// Sign-off confirm dialog state (used when plan has unconfirmed contributions)
const showSignOffConfirm = ref(false);
const signOffUnconfirmedCount = ref(0);

const cascadeSummary = computed<string[]>(() => {
  if (!project.value) return [];
  const plan = projectsStore.implementationPlans[project.value.id] ?? null;
  const contribs = planContributions.value;
  const milestoneCount = milestones.value.length;
  const subCount = contribs.filter(c => !!c.parent_contribution).length;
  const topCount = contribs.length - subCount;
  return [
    plan ? '1 implementation plan' : '0 implementation plans',
    `${milestoneCount} milestone${milestoneCount === 1 ? '' : 's'}`,
    `${topCount} contribution${topCount === 1 ? '' : 's'}`,
    `${subCount} sub-contribution${subCount === 1 ? '' : 's'}`,
  ];
});

function copyLink() {
  if (!project.value) return;
  const link = `${window.location.origin}/dashboard/projects/${project.value.id}`;
  navigator.clipboard.writeText(link).catch(() => undefined);
  $q.notify({ type: 'positive', message: 'Project link copied!' });
}

function onDeleteRequested() {
  showEditDialog.value = false;
  showDestroy.value = true;
}

async function confirmDestroy() {
  if (!project.value) return;
  archivingProject.value = true;
  try {
    await projectsStore.archive(project.value.id);
    showDestroy.value = false;
    await router.push({ name: 'projects' });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to delete project' });
  } finally {
    archivingProject.value = false;
  }
}

// ── Milestone edit/archive state ─────────────────────────────────────────────

const editingMilestone = ref<Milestone | null>(null);
const showArchiveMilestone = ref(false);
const archivingMilestone = ref<Milestone | null>(null);
const archivingMilestoneLoading = ref(false);

const milestoneArchiveMessage = computed(() => {
  const ms = archivingMilestone.value;
  if (!ms || !project.value) return '';
  const childContribs = planContributions.value.filter(c => c.milestone_id === ms.milestone_id);
  const subs = childContribs.filter(c => !!c.parent_contribution).length;
  const tops = childContribs.length - subs;
  return `Archiving "${ms.title}" will also archive ${tops} contribution${tops === 1 ? '' : 's'} and ${subs} sub-contribution${subs === 1 ? '' : 's'}. This cannot be undone from the UI.`;
});

function openEditMilestone(ms: Milestone) {
  editingMilestone.value = ms;
  showAddMilestoneDialog.value = true;
}

function confirmArchiveMilestone(ms: Milestone) {
  archivingMilestone.value = ms;
  showArchiveMilestone.value = true;
}

// Triggered from inside the milestone edit form's Danger Zone.
// Closes the edit dialog and opens the archive confirmation.
function onDeleteMilestoneFromForm() {
  if (editingMilestone.value) {
    archivingMilestone.value = editingMilestone.value;
    showAddMilestoneDialog.value = false;
    editingMilestone.value = null;
    showArchiveMilestone.value = true;
  }
}

async function doArchiveMilestone() {
  if (!archivingMilestone.value || !project.value) return;
  archivingMilestoneLoading.value = true;
  try {
    await projectsStore.archiveMilestone(project.value.id, archivingMilestone.value.milestone_id);
    showArchiveMilestone.value = false;
    archivingMilestone.value = null;
    $q.notify({ type: 'positive', message: 'Milestone archived.' });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to archive milestone' });
  } finally {
    archivingMilestoneLoading.value = false;
  }
}

// ── Contribution edit/archive state ──────────────────────────────────────────

const editingContribution = ref<Contribution | null>(null);
const showContribForm = ref(false);
const showArchiveContrib = ref(false);
const archivingContribution = ref<Contribution | null>(null);
const archivingContribLoading = ref(false);
// What to do with the archived contribution's sub-contributions; the archiver
// must pick one when there are any (#845).
const subContribChoice = ref<'archive' | 'promote' | null>(null);

const archivingSubCount = computed(() => {
  const c = archivingContribution.value;
  if (!c) return 0;
  return allProjectContributions.value.filter(
    (x) => x.parent_contribution === c.id && x.status !== 'archived',
  ).length;
});

const contribArchiveMessage = computed(() => {
  const c = archivingContribution.value;
  if (!c || !project.value) return '';
  const subs = archivingSubCount.value;
  if (subs > 0) {
    return `"${c.title}" has ${subs} sub-contribution${subs === 1 ? '' : 's'}. Choose what happens to ${subs === 1 ? 'it' : 'them'}. Rewarded sub-contributions are never archived.`;
  }
  return `Archiving "${c.title}" can be undone from the Archived contributions list.`;
});

function openEditContribution(c: Contribution) {
  editingContribution.value = c;
  showContribForm.value = true;
}

function onEditContributionFromDialog(c: Contribution) {
  // Close the detail dialog, then open the edit form on the next tick so the
  // two dialogs don't stack visually.
  showContributionDetail.value = false;
  setTimeout(() => openEditContribution(c), 0);
}

function onArchiveContributionFromDialog(c: Contribution) {
  // Close the detail dialog, then open the archive-confirm dialog on next tick.
  showContributionDetail.value = false;
  setTimeout(() => confirmArchiveContribution(c), 0);
}

function confirmArchiveContribution(c: Contribution) {
  subContribChoice.value = null;
  archivingContribution.value = c;
  showArchiveContrib.value = true;
}

// Triggered from inside the contribution edit form's Danger Zone.
// Closes the edit dialog and opens the archive confirmation.
function onDeleteContributionFromForm() {
  if (editingContribution.value) {
    subContribChoice.value = null;
    archivingContribution.value = editingContribution.value as Contribution;
    showContribForm.value = false;
    editingContribution.value = null;
    showArchiveContrib.value = true;
  }
}

// Refresh BOTH the implementation plan (top-level contributions hydrated into
// milestones) AND the flat project-contributions list (which backs the
// sub-contribution list in the detail dialog). Keeping both refetches in one
// helper stops the save and archive handlers from drifting on which lists they
// refresh — the drift that left edited sub-contributions stale until a
// navigation away and back (#751).
// Coalesce concurrent refreshes so a single action (e.g. archiving) never fires
// two space-wide refetches at once: the handler's explicit refresh and the
// SSE/tree-change watcher's own non-awaited refresh collapse into one in-flight
// call. A change that lands mid-refresh sets a trailing flag so one more round
// runs after the current one — no update is lost (#909).
let refreshInFlight: Promise<void> | null = null;
let refreshPending = false;

async function refreshPlanAndContributions(): Promise<void> {
  if (!project.value) return;
  if (refreshInFlight) {
    refreshPending = true;
    return refreshInFlight;
  }
  refreshInFlight = (async () => {
    try {
      do {
        refreshPending = false;
        const id = project.value?.id;
        if (!id) break;
        await Promise.all([
          projectsStore.fetchImplementationPlan(id),
          projectsStore.fetchProjectContributions(id),
        ]);
        // Keep an open detail dialog in sync with the freshly-fetched data so an
        // edit to the viewed contribution (or a sub-contribution) shows at once.
        refreshViewingContribution();
      } while (refreshPending);
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

// Re-point viewingContribution at the freshest copy from the refetched data so
// the open detail dialog reflects a just-saved edit without a re-navigation.
function refreshViewingContribution() {
  const current = viewingContribution.value;
  if (!current) return;
  const fresh =
    planContributions.value.find((c) => c.id === current.id) ??
    allProjectContributions.value.find((c) => c.id === current.id);
  if (fresh) viewingContribution.value = { ...fresh };
}

// Archived contributions that can be restored right now: a sub-contribution
// whose parent is still archived is hidden, since the parent is restored first.
const archivedContributions = computed(() => {
  const all = allProjectContributions.value;
  const archivedIds = new Set(all.filter((c) => c.status === 'archived').map((c) => c.id));
  return all.filter(
    (c) =>
      c.status === 'archived' &&
      !(c.parent_contribution && archivedIds.has(c.parent_contribution)),
  );
});

const restoringContributionId = ref<string | null>(null);

// Archived contributions (#860): the list can grow extremely long, so it is
// collapsed by default — only the header + count show until the user expands it.
const archivedExpanded = ref(false);

async function doRestoreContribution(c: Contribution) {
  if (!project.value || restoringContributionId.value) return;
  restoringContributionId.value = c.id;
  try {
    await contributionsStore.restore(c.id);
    await refreshPlanAndContributions();
    $q.notify({ type: 'positive', message: `"${c.title}" restored. The plan needs to be signed off again.` });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to restore contribution' });
  } finally {
    restoringContributionId.value = null;
  }
}

async function doArchiveContribution() {
  if (!archivingContribution.value || !project.value) return;
  const archivedId = archivingContribution.value.id;
  archivingContribLoading.value = true;
  try {
    await contributionsStore.archive(
      archivedId,
      archivingSubCount.value > 0 ? (subContribChoice.value ?? undefined) : undefined,
    );
  } catch (e) {
    // On failure, surface the error and leave the dialog open with the card
    // intact — nothing was archived (#909).
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to archive contribution' });
    archivingContribLoading.value = false;
    return;
  }
  // The archive request itself has already succeeded: clear the spinner and
  // close the dialog NOW, rather than gating them on the full plan/contributions
  // refetch below. The reporter saw the dialog keep spinning long after the card
  // had already disappeared, because the spinner was bound to that redundant
  // refetch (#909).
  archivingContribLoading.value = false;
  // Close the contribution detail dialog if it's showing the archived
  // contribution (so the user isn't left looking at a stale view of an
  // archived item).
  if (viewingContribution.value?.id === archivedId) {
    showContributionDetail.value = false;
    viewingContribution.value = null;
  }
  showArchiveContrib.value = false;
  archivingContribution.value = null;
  $q.notify({ type: 'positive', message: 'Contribution archived.' });
  // Reconcile the plan AND the flat project-contributions list (which backs the
  // sub-contribution list) in the background so archived subs drop out of the
  // view. This coalesces with the SSE/tree-change watcher's own refresh, so one
  // archive triggers at most one concurrent space-wide refetch.
  void refreshPlanAndContributions();
}

async function onContributionSave(payload: Record<string, unknown>) {
  if (!editingContribution.value || !project.value) return;
  // contribution_type isn't in UpdateContributionRequest; milestone_id is not a
  // plain-update field (it routes through the dedicated move endpoint). Strip
  // both before sending the update.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { contribution_type, milestone_id, ...rest } = payload as {
    contribution_type?: string;
    milestone_id?: string;
  } & UpdateContributionRequest;
  const req = rest as UpdateContributionRequest;
  // Capture the contribution this save is for. The save awaits several network
  // round-trips (update, optional move, refresh); meanwhile the user may open
  // the edit dialog for a *different* contribution (or reopen this one). The
  // post-save close/reset must only fire if the form is still editing the same
  // contribution we started saving — otherwise it would close an unrelated edit
  // and discard the user's unsaved work (#914).
  const savedId = editingContribution.value.id;
  const targetMilestoneId =
    typeof milestone_id === 'string' && milestone_id !== editingContribution.value.milestone_id
      ? milestone_id
      : undefined;
  try {
    await contributionsStore.update(savedId, req);
    if (targetMilestoneId) {
      await contributionsStore.move(savedId, targetMilestoneId);
    }
    // Refresh the plan AND the flat project-contributions list (+ any open
    // detail dialog) so the edit shows immediately — the plan alone does not
    // hydrate sub-contributions, so the sub-list would stay stale (#751).
    await refreshPlanAndContributions();
    // Only close/reset the form if it is still editing the contribution whose
    // save just completed — never a second edit the user opened meanwhile (#914).
    if (editingContribution.value?.id === savedId) {
      showContribForm.value = false;
      editingContribution.value = null;
    }
    $q.notify({ type: 'positive', message: 'Contribution updated!' });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to update contribution' });
  }
}

const showAssignDialog = ref(false);
const assignTarget = ref<Contribution | null>(null);
const assignMode = ref<'group' | 'member' | null>(null);
const assignSelectedGroup = ref<string | null>(null);
const assignSelectedMember = ref<string | null>(null);
const assignSelectedMemberName = ref<string | null>(null);
const assigningContribution = ref(false);

const assignGroupOptions = [
  { label: 'Stewards', value: 'steward' },
  { label: 'Members', value: 'all' },
];

const canSubmitAssign = computed(() => {
  if (assignMode.value === 'group') return !!assignSelectedGroup.value;
  if (assignMode.value === 'member') return !!assignSelectedMember.value;
  // Also allow submit if a registered member was selected directly
  return !!assignSelectedMember.value;
});

const newPlan = ref({ total_budget: '', project_lead: '', project_steward_id: '' });

// ── Derived ──────────────────────────────────────────────────────────────────

const implementationPlan = computed(() => {
  const id = project.value?.id;
  if (!id) return null;
  return projectsStore.implementationPlans[id] ?? null;
});

const milestones = computed(() =>
  (implementationPlan.value?.milestones ?? []).filter((m) => m.status !== 'archived'),
);

const allProjectContributions = computed<Contribution[]>(() => {
  const id = project.value?.id;
  if (!id) return [];
  return projectsStore.projectContributions[id] ?? [];
});

const planContributions = computed<Contribution[]>(() => {
  // Use hydrated contributions from milestones (populated by HydratePlan in the backend)
  const hydrated = milestones.value.flatMap((m) => (m.contributions ?? []) as Contribution[]);
  const list = hydrated.length > 0
    ? hydrated
    // Fallback: join contribution_ids with separately-fetched project contributions
    : (() => {
        const contribIds = new Set(milestones.value.flatMap((m) => m.contribution_ids ?? []));
        return allProjectContributions.value.filter((c) => contribIds.has(c.contribution_id ?? c.id));
      })();
  // Exclude archived contributions from progress / counts / sign-off readiness.
  return list.filter((c) => c.status !== 'archived');
});

// Top-level contributions only: a sub shown nested under its parent must not
// inflate the plan's contribution count, confirmation progress or sign-off
// readiness, even when it wrongly carries a milestone_id (#773).
const topLevelPlanContributions = computed(() =>
  topLevelContributions(planContributions.value),
);

// Contributions captured in the plan draft but not yet placed in a milestone
// (#777). A holding area so planners can jot down work before deciding where
// it fits. These are deliberately excluded from planContributions above, so
// they don't count toward confirmation progress or block plan sign-off.
const unassignedPlanContributions = computed(() =>
  unassignedContributions(allProjectContributions.value),
);

const confirmedCount = computed(
  () => topLevelPlanContributions.value.filter((c) => c.status === 'confirmed').length,
);

const confirmationProgress = computed(() => {
  const total = topLevelPlanContributions.value.length;
  return total > 0 ? confirmedCount.value / total : 0;
});

const allContributionsConfirmed = computed(
  () =>
    topLevelPlanContributions.value.length > 0 &&
    topLevelPlanContributions.value.every((c) => c.status === 'confirmed'),
);

const canSignOffPlan = computed(
  // Allow sign-off when every milestone has at least one contribution. If not
  // all contributions are confirmed, the user is asked to confirm in a dialog
  // before sign-off proceeds (handled in handleSignOffPlan).
  () => milestones.value.length > 0 && milestones.value.every((m) => (m.contribution_ids?.length ?? 0) > 0),
);

// Plan was previously signed off (signed_off_at is set as historical record)
// but is no longer signed off — meaning a milestone or contribution was edited
// or archived since the last signoff and re-signoff is required.
const planWasModified = computed(
  () =>
    !!implementationPlan.value
    && !implementationPlan.value.signed_off
    && !!implementationPlan.value.signed_off_at,
);

// Toggles the "Show changes" redline view in place of the milestone list.
const showChangesActive = ref(false);

const appStore = useAppStore();

const signedOffByLabel = computed(() =>
  resolveAidDisplay(implementationPlan.value?.signed_off_by, profilesStore.profilesByAid, {
    aid: appStore.orgAid,
    name: appStore.orgName,
  }),
);

const linkedProposals = computed(() => {
  const p = project.value;
  if (!p?.proposal_ids?.length) return [];
  return proposalsStore.proposals.filter((pr) => p.proposal_ids!.includes(pr.id));
});

// Community members for AssignRoleDialog — fetched from SharedProfile API
const communityMembersList = ref<{ id: string; name: string; role: string }[]>([]);
const communityMembers = computed(() => communityMembersList.value);

// Resolve lead/steward display names from community members list
const resolvedLeadName = computed(() => {
  const id = project.value?.project_lead_id;
  if (!id) return '';
  const member = communityMembersList.value.find(m => m.id === id);
  return member?.name || project.value?.project_lead_name || id.slice(0, 12) + '...';
});

const resolvedStewardName = computed(() => {
  const id = project.value?.project_steward_id;
  if (!id) return '';
  const member = communityMembersList.value.find(m => m.id === id);
  return member?.name || project.value?.project_steward_name || id.slice(0, 12) + '...';
});

async function loadCommunityMembers() {
  try {
    const { BACKEND_URL } = await import('src/lib/api/client');
    // SharedProfiles have displayName + status; CommunityProfiles have role
    const [sharedResp, communityResp] = await Promise.all([
      fetch(`${BACKEND_URL}/api/v1/profiles/SharedProfile`),
      fetch(`${BACKEND_URL}/api/v1/profiles/CommunityProfile`),
    ]);
    const shared = sharedResp.ok ? await sharedResp.json() : { profiles: [] };
    const community = communityResp.ok ? await communityResp.json() : { profiles: [] };

    // Build a role map from CommunityProfiles (keyed by userAID)
    const roleMap = new Map<string, string>();
    for (const p of (community.profiles ?? []) as { data: Record<string, string> }[]) {
      const aid = p.data?.userAID;
      if (aid) roleMap.set(aid, p.data?.role ?? 'Member');
    }

    // Map SharedProfiles to member list, excluding pending and removed
    communityMembersList.value = ((shared.profiles ?? []) as { id: string; data: Record<string, string> }[])
      .filter(p => p.data?.displayName && p.data?.status !== 'pending' && p.data?.status !== 'removed')
      .map(p => {
        const aid = p.data?.aid || p.id.replace('SharedProfile-', '');
        return {
          id: aid,
          name: p.data.displayName,
          role: roleMap.get(aid) ?? 'Member',
        };
      });
  } catch {
    communityMembersList.value = [];
  }
}

// ── Comments ─────────────────────────────────────────────────────────────────

const projectComments = computed(
  () => (project.value ? projectsStore.commentsByProject[project.value.id] ?? [] : []),
);
const newComment = ref('');
const sendingComment = ref(false);

function commentDisplayName(c: { user_id: string; user_name: string }): string {
  return profilesStore.profilesByAid[c.user_id]?.displayName
    ?? c.user_name
    ?? c.user_id.slice(0, 12) + '...';
}

async function submitComment() {
  const text = newComment.value.trim();
  if (!text || sendingComment.value || !project.value) return;
  if (!currentUserId.value) return;
  sendingComment.value = true;
  try {
    await projectsStore.addComment(
      project.value.id,
      currentUserId.value,
      currentUserName.value || currentUserId.value,
      text,
    );
    newComment.value = '';
    const newCount = projectsStore.commentsByProject[project.value.id]?.length ?? 0;
    void commentCursorsStore.markRead('project', project.value.id, newCount);
  } catch (err) {
    $q.notify({ type: 'negative', message: err instanceof Error ? err.message : 'Failed to add comment' });
  } finally {
    sendingComment.value = false;
  }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

onMounted(async () => {
  void loadProject(route.params.id as string);
  void loadCommunityMembers();
});

onBeforeUnmount(() => {
  projectsStore.currentProject = null;
});

watch(
  () => route.params.id,
  (newId) => {
    if (newId) void loadProject(newId as string);
  },
);

// Reset editingMilestone when the milestone dialog closes without submitting
watch(showAddMilestoneDialog, (open) => {
  if (!open) editingMilestone.value = null;
});

// Refresh implementation plan when contribution events arrive via SSE
// Includes both local API events (colon-separated) and P2P sync events (underscore-separated)
watch(lastEvent, (event) => {
  if (!event || !project.value) return;
  const refreshEvents = [
    // Local API SSE events
    'contribution:registered',
    'contribution:shared',
    'contribution:confirmed',
    'contribution:assigned',
    'contribution:needs_review',
    'contribution:approved',
    'contribution:declined',
    'contribution:accepted',
    'contribution:reviewed',
    'contribution:evidence_edited',
    'contribution:signed_off',
    'contribution:updated',
    'implementation_plan:signed_off',
    // P2P sync events from tree listener
    'contribution_updated',
    'plan_updated',
    'project_updated',
    'milestone_updated',
  ];
  if (event.type === 'project:comment_added') {
    const data = event.data as { project_id?: string } | undefined;
    if (data?.project_id === project.value.id) {
      void projectsStore.fetchComments(project.value.id).then(() => {
        if (!project.value) return;
        const count = projectsStore.commentsByProject[project.value.id]?.length ?? 0;
        void commentCursorsStore.markRead('project', project.value.id, count);
      });
    }
    return;
  }
  if (refreshEvents.includes(event.type)) {
    // Refresh the plan AND the flat project-contributions list (the latter backs
    // the sub-contribution list), then re-sync any open detail dialog (#751).
    void refreshPlanAndContributions();
    // If the dialog is open, re-fetch the viewing contribution to pick up child updates
    if (viewingContribution.value && (event.type === 'contribution_updated' || event.type === 'contribution:updated')) {
      import('src/lib/api/contributions').then(({ getContribution }) => {
        getContribution(viewingContribution.value!.id).then((fresh) => {
          viewingContribution.value = { ...viewingContribution.value!, ...fresh };
        }).catch(() => {});
      });
    }
    // Also refresh the project itself for status changes
    if (event.type === 'project_updated' || event.type === 'implementation_plan:signed_off') {
      projectsStore.fetchProject(project.value.id);
    }
  }
});

// ── Data loading ─────────────────────────────────────────────────────────────

async function loadProject(id: string) {
  // Fetch project, proposals, and implementation plan in parallel.
  // fetchProject uses cached data from the projects list for instant display.
  // fetchProjectContributions populates the full contribution list (including
  // sub-contributions) used by the milestone cards' sub-contribution lookup.
  await Promise.all([
    projectsStore.fetchProject(id),
    proposalsStore.fetchProposals(),
    projectsStore.fetchImplementationPlan(id),
    projectsStore.fetchProjectContributions(id),
    projectsStore.fetchComments(id),
  ]);
  // Mark this project's comments as read for the current user.
  const count = projectsStore.commentsByProject[id]?.length ?? 0;
  void commentCursorsStore.markRead('project', id, count);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function formatStatus(status: string): string {
  return status.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase());
}

// ── Handlers ─────────────────────────────────────────────────────────────────

async function handleEditSubmit(data: {
  title: string;
  description: string;
  budget?: string;
  duration?: string;
  start_date?: string;
  end_date?: string;
  images?: import('src/lib/api/projects').ProjectImage[];
}) {
  if (!project.value) return;
  isSubmitting.value = true;
  submitError.value = null;
  try {
    await projectsStore.update(project.value.id, data);
    showEditDialog.value = false;
    $q.notify({ type: 'positive', message: 'Project updated!' });
  } catch (e) {
    submitError.value = e instanceof Error ? e.message : 'Update failed';
  } finally {
    isSubmitting.value = false;
  }
}

async function handleLinkProposal(proposalId: string) {
  if (!project.value) return;
  linking.value = true;
  try {
    await projectsStore.linkProposal(project.value.id, proposalId);
    $q.notify({ type: 'positive', message: 'Proposal linked!' });
  } catch {
    $q.notify({ type: 'negative', message: 'Failed to link proposal' });
  } finally {
    linking.value = false;
  }
}

async function handleCreatePlan() {
  if (!project.value || !newPlan.value.total_budget.trim()) return;
  creatingPlan.value = true;
  try {
    await projectsStore.createPlan(project.value.id, {
      project_id: project.value.id,
      total_budget: newPlan.value.total_budget.trim(),
      project_lead: newPlan.value.project_lead.trim() || 'TBD',
      project_steward_id: newPlan.value.project_steward_id.trim() || 'TBD',
    });
    showCreatePlanDialog.value = false;
    newPlan.value = { total_budget: '', project_lead: '', project_steward_id: '' };
    $q.notify({ type: 'positive', message: 'Implementation plan created!' });
  } catch {
    $q.notify({ type: 'negative', message: 'Failed to create plan' });
  } finally {
    creatingPlan.value = false;
  }
}

async function handleAddMilestone(req: CreateMilestoneRequest | UpdateMilestoneRequest) {
  if (!project.value) return;
  addingMilestone.value = true;
  try {
    if (editingMilestone.value) {
      // Edit existing milestone
      await projectsStore.updateMilestone(project.value.id, editingMilestone.value.milestone_id, req as UpdateMilestoneRequest);
      $q.notify({ type: 'positive', message: 'Milestone updated!' });
    } else {
      // Auto-create implementation plan if it doesn't exist yet
      let planId = implementationPlan.value?.id;
      if (!planId) {
        const plan = await projectsStore.createPlan(project.value.id, {
          project_id: project.value.id,
          total_budget: 'TBD',
          project_lead: 'TBD',
          project_steward_id: 'TBD',
        });
        planId = plan.id;
      }
      await projectsStore.addMilestone(planId, project.value.id, {
        title: (req as CreateMilestoneRequest).title,
        duration: req.duration,
        contribution_ids: [],
      });
      $q.notify({ type: 'positive', message: 'Milestone added successfully!' });
    }
    showAddMilestoneDialog.value = false;
    editingMilestone.value = null;
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to save milestone' });
  } finally {
    addingMilestone.value = false;
  }
}

function handleSignOffPlan() {
  if (!project.value || !implementationPlan.value) return;
  const unconfirmed = topLevelPlanContributions.value.filter((c) => c.status !== 'confirmed').length;
  if (unconfirmed > 0) {
    signOffUnconfirmedCount.value = unconfirmed;
    showSignOffConfirm.value = true;
    return;
  }
  void doSignOffPlan();
}

async function doSignOffPlan() {
  if (!project.value || !implementationPlan.value) return;
  showSignOffConfirm.value = false;
  signingOffPlan.value = true;
  try {
    await projectsStore.signOffPlan(implementationPlan.value.id, project.value.id);
    // Re-fetch project to pick up updated status (e.g. created → active)
    await projectsStore.fetchProject(project.value.id);
    $q.notify({ type: 'positive', message: 'Implementation plan signed off!' });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to sign off' });
  } finally {
    signingOffPlan.value = false;
  }
}

async function onSubmitCompletion() {
  if (!project.value) return;
  try {
    await projectsStore.submitCompletion(project.value.id);
    $q.notify({ type: 'positive', message: 'Project submitted for steward review!' });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to submit completion' });
  }
}

async function onApproveCompletion() {
  if (!project.value) return;
  try {
    await projectsStore.approveCompletion(project.value.id);
    $q.notify({ type: 'positive', message: 'Project marked as completed!' });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to approve completion' });
  }
}

async function onRejectCompletion(reason: string) {
  if (!project.value) return;
  try {
    await projectsStore.rejectCompletion(project.value.id, reason);
    $q.notify({ type: 'positive', message: 'Project sent back for revision.' });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to send back' });
  }
}

function openAssignRole(role: 'lead' | 'steward') {
  assignRoleTarget.value = role;
  showAssignRoleDialog.value = true;
}

async function handleAssignRole(userId: string) {
  if (!project.value) return;
  assigningRole.value = true;
  try {
    await projectsStore.assignRole(project.value.id, assignRoleTarget.value, userId);
    showAssignRoleDialog.value = false;
    $q.notify({ type: 'positive', message: `${assignRoleTarget.value === 'lead' ? 'Project Lead' : 'Project Steward'} assigned!` });
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to assign role' });
  } finally {
    assigningRole.value = false;
  }
}

function handleCreateContribution(milestoneId: string) {
  createContributionMilestoneId.value = milestoneId;
  showCreateContributionDialog.value = true;
}

// Create a contribution with no milestone — it lands in the plan draft's
// unassigned holding area (#777).
function handleCreateUnassignedContribution() {
  createContributionMilestoneId.value = undefined;
  showCreateContributionDialog.value = true;
}

async function handleCreateContributionSubmit(req: CreateContributionRequest) {
  creatingContribution.value = true;
  try {
    await contributionsStore.create(req);
    showCreateContributionDialog.value = false;
    $q.notify({ type: 'positive', message: 'Contribution created!' });
    // Refresh the plan (milestone contributions) AND the project's contributions
    // list — a contribution created with no milestone lands only in the latter,
    // which feeds the unassigned holding area (#777).
    if (project.value) {
      await Promise.all([
        projectsStore.fetchImplementationPlan(project.value.id),
        projectsStore.fetchProjectContributions(project.value.id),
      ]);
    }
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to create contribution' });
  } finally {
    creatingContribution.value = false;
  }
}

function handleCreateChildContribution(parentId: string) {
  createSubParentId.value = parentId;
  showCreateSubDialog.value = true;
}

async function handleCreateSubContributionSubmit(req: CreateContributionRequest) {
  if (!createSubParentId.value) return;
  creatingContribution.value = true;
  try {
    const { parent } = await contributionsStore.createChild(createSubParentId.value, req);
    showCreateSubDialog.value = false;
    $q.notify({ type: 'positive', message: 'Sub-contribution created!' });
    // Update the viewing contribution with the refreshed parent (includes new child_contributions)
    if (viewingContribution.value?.id === createSubParentId.value && parent) {
      viewingContribution.value = { ...viewingContribution.value, ...parent } as Contribution;
    }
    if (project.value) await projectsStore.fetchImplementationPlan(project.value.id);
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to create sub-contribution' });
  } finally {
    creatingContribution.value = false;
  }
}

function handleViewContribution(contribution: Contribution) {
  viewingContribution.value = contribution;
  showContributionDetail.value = true;
}

async function handleContributionUpdate(updated: Contribution & { _action?: string }) {
  // Dispatch the action if specified (e.g. confirm/approve-sub from ContributionCardCompact)
  if (updated._action === 'confirm') {
    try {
      await contributionsStore.confirm(updated.id);
      $q.notify({ type: 'positive', message: 'Contribution confirmed!' });
    } catch (e) {
      $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to confirm' });
    }
  } else if (updated._action === 'approve-sub') {
    try {
      await contributionsStore.approveSub(updated.id);
      $q.notify({ type: 'positive', message: 'Sub-contribution approved!' });
    } catch (e) {
      $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to approve' });
    }
  }

  // Update the viewing contribution if it's the same one (keeps dialog in sync)
  if (viewingContribution.value?.id === updated.id) {
    viewingContribution.value = { ...viewingContribution.value, ...updated };
  }

  // Refresh both the implementation plan AND project contributions so the
  // milestone view (top-level) and collapsible sub-contributions list both
  // pick up the new status, and re-point the open dialog at the fresh data so
  // a structural change (e.g. promoting a sub-contribution, #778) is reflected
  // in the viewed parent's sub-list immediately.
  await refreshPlanAndContributions();
}

async function handleReorderContributions(orderedIds: string[]) {
  try {
    await contributionsStore.reorder(orderedIds);
    if (project.value) {
      await Promise.all([
        projectsStore.fetchImplementationPlan(project.value.id),
        projectsStore.fetchProjectContributions(project.value.id),
      ]);
    }
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to reorder contributions' });
  }
}

function handleAssignContribution(contribution: Contribution) {
  assignTarget.value = contribution;
  assignMode.value = null;
  assignSelectedGroup.value = null;
  assignSelectedMember.value = null;
  assignSelectedMemberName.value = null;
  showAssignDialog.value = true;
}

function selectMember(id: string, name: string) {
  assignSelectedMember.value = id;
  assignSelectedMemberName.value = name;
  assignMode.value = 'member';
  assignSelectedGroup.value = null;
}

async function submitAssign() {
  if (!assignTarget.value) return;
  assigningContribution.value = true;
  try {
    if (assignMode.value === 'group' && assignSelectedGroup.value) {
      // Share with group → status becomes "shared"
      await contributionsStore.share(assignTarget.value.id, {
        shared_with_roles: [assignSelectedGroup.value],
      });
      $q.notify({ type: 'positive', message: 'Contribution shared with group!' });
    } else if (assignSelectedMember.value) {
      // Offer to member → status becomes "assigned"
      await contributionsStore.offer(assignTarget.value.id, {
        offered_to: assignSelectedMember.value,
        offered_to_name: assignSelectedMemberName.value || assignSelectedMember.value,
      });
      $q.notify({ type: 'positive', message: 'Contribution assigned to member!' });
    }
    showAssignDialog.value = false;
    if (project.value) await projectsStore.fetchImplementationPlan(project.value.id);
  } catch (e) {
    $q.notify({ type: 'negative', message: e instanceof Error ? e.message : 'Failed to assign' });
  } finally {
    assigningContribution.value = false;
  }
}
</script>

<style scoped lang="scss">
.project-detail-page {
  padding: 24px;
  max-width: 960px;
  margin: 0 auto;
}

.loading-state,
.empty-state {
  text-align: center;
  padding: 60px 20px;
  color: var(--matou-muted-foreground);
}

.page-nav {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 20px;
}

.page-nav-label {
  font-size: 0.875rem;
  color: var(--matou-muted-foreground);
}

// ── Project header ──────────────────────────────────────────────────────────

.project-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 24px;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--matou-border);
}

.project-header-main {
  flex: 1;
  min-width: 0;
}

.header-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}

.project-status-badge {
  display: inline-block;
  font-size: 0.75rem;
  font-weight: 500;
  padding: 3px 10px;
  border-radius: 12px;
  text-transform: capitalize;
  background: var(--matou-muted);
  color: var(--matou-muted-foreground);

  &.created { background: #e0e7ff; color: #4338ca; }
  &.active { background: color-mix(in srgb, var(--matou-accent) 12%, transparent); color: var(--matou-accent); }
  &.pending_completion { background: #ffedd5; color: #c2410c; }
  &.completed { background: #dbeafe; color: #2563eb; }
  &.archived { background: #f3f4f6; color: #6b7280; }
}

.created-status-hint {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 10px 0 2px;
  padding: 10px 12px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--matou-accent) 8%, transparent);
  color: var(--matou-muted-foreground);
  font-size: 0.85rem;
  line-height: 1.5;
  max-width: 640px;

  strong {
    color: var(--matou-foreground);
    font-weight: 600;
  }
}

.created-status-hint-icon {
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  margin-top: 1px;
  color: var(--matou-accent);
}

.project-title {
  font-size: 2rem;
  font-weight: 700;
  margin: 0 0 8px;
  color: var(--matou-foreground);
  line-height: 1.2;
}

.project-description {
  color: var(--matou-muted-foreground);
  font-size: 1rem;
  margin: 0 0 16px;
  line-height: 1.6;
}

.project-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 16px;
}

.project-meta-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  font-size: 0.85rem;
  color: var(--matou-muted-foreground);
}

.meta-fact {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.meta-fact-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}

.team-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.team-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: 12px;
  font-size: 0.82rem;
  font-weight: 500;
  border: none;
  font-family: inherit;

  &.lead {
    background: color-mix(in srgb, var(--matou-accent) 12%, transparent);
    color: var(--matou-chart-2);
  }

  &.steward {
    background: color-mix(in srgb, var(--matou-primary) 10%, transparent);
    color: var(--matou-accent);
  }

  &.clickable {
    cursor: pointer;
    transition: filter 0.12s ease, transform 0.12s ease;

    &:hover {
      filter: brightness(0.95);
    }
    &:active {
      transform: translateY(1px);
    }
  }
}

.team-edit-icon {
  width: 12px;
  height: 12px;
  opacity: 0.7;
  margin-left: 2px;
  flex-shrink: 0;
}

.assign-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: 12px;
  font-size: 0.82rem;
  font-weight: 500;
  background: transparent;
  border: 1px dashed var(--matou-border);
  color: var(--matou-muted-foreground);
  cursor: pointer;
  transition: all 0.12s ease;

  &:hover {
    border-color: var(--matou-primary);
    color: var(--matou-primary);
  }
}

.team-icon {
  width: 14px;
  height: 14px;
}

// ── Content sections ────────────────────────────────────────────────────────

.content-section {
  background: var(--matou-card);
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius);
  padding: 16px 20px;
  margin-bottom: 16px;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}

.section-title {
  font-size: 1rem;
  font-weight: 600;
  color: var(--matou-foreground);
  margin: 0 0 14px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.section-icon {
  width: 18px;
  height: 18px;
  color: var(--matou-primary);
}

.section-actions {
  display: flex;
  gap: 6px;
}

.signed-off-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 0.75rem;
  padding: 2px 10px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--matou-accent) 12%, transparent);
  color: var(--matou-accent);
}

.signed-off-icon {
  width: 12px;
  height: 12px;
}

// ── Proposals ────────────────────────────────────────────────────────────────

.proposals-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.proposal-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  background: var(--matou-secondary);
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius-sm);
  cursor: pointer;
  transition: border-color 0.12s ease;

  &:hover {
    border-color: var(--matou-accent);
  }
}

.proposal-title {
  flex: 1;
  font-size: 0.9rem;
  font-weight: 500;
  color: var(--matou-foreground);
}

.proposal-status-badge {
  font-size: 0.7rem;
  padding: 2px 8px;
  border-radius: 10px;
  font-weight: 500;
  flex-shrink: 0;
  background: var(--matou-muted);
  color: var(--matou-muted-foreground);
}

.row-arrow {
  width: 14px;
  height: 14px;
  color: var(--matou-muted-foreground);
}

// ── Plan ─────────────────────────────────────────────────────────────────────

.empty-plan,
.empty-milestones {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--matou-muted-foreground);
  font-size: 0.875rem;
  padding: 2rem 1rem;
  text-align: center;
}

.empty-hint {
  font-size: 0.8rem;
  color: var(--matou-muted-foreground);
  opacity: 0.7;
}

.empty-icon {
  width: 32px;
  height: 32px;
  opacity: 0.4;
}

.progress-bar {
  height: 6px;
  border-radius: 3px;
  margin-top: 8px;
}

.sign-off-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  background: color-mix(in srgb, var(--matou-primary) 5%, transparent);
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius-sm);
  margin-bottom: 16px;

  &.ready {
    background: rgba(234, 179, 8, 0.08);
    border-color: #eab308;
  }
}

.banner-body {
  flex: 1;
  min-width: 0;
}

.plan-modified-banner {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 16px;
  background: rgba(239, 68, 68, 0.08);
  border: 1px solid #ef4444;
  border-radius: var(--matou-radius-sm);
  margin-bottom: 16px;

  .banner-icon { color: #b91c1c; }
}

.banner-content {
  flex: 1;
  min-width: 0;
}

.banner-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 12px;

  .q-btn {
    min-width: 180px;
  }

  @media (max-width: 767px) {
    flex-wrap: wrap;

    .q-btn {
      min-width: 0;
      width: 100%;
    }
  }
}

.banner-icon {
  width: 20px;
  height: 20px;
  color: #ca8a04;
  flex-shrink: 0;
}

.banner-title {
  font-size: 0.9rem;
  font-weight: 600;
  color: var(--matou-foreground);
}

.banner-subtitle {
  font-size: 0.8rem;
  color: var(--matou-foreground);
  opacity: 0.8;
  margin-top: 4px;
  line-height: 1.4;
}

.milestones-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

// ── Unassigned contributions holding area (#777) ─────────────────────────────

.unassigned-section {
  margin-top: 16px;
  padding: 14px 16px;
  border: 1px dashed var(--matou-border);
  border-radius: var(--matou-radius-sm);
  background: var(--matou-secondary);
  // #823: isolate the holding area onto its own stacking + compositing layer.
  // The compact contribution cards carry a translucent status "wash"; composited
  // over this section's tinted background inside the scrolling plan, Chromium
  // left partial-repaint ghosts — the tint looked mis-layered behind the cards
  // and flickered as a card's hover box-shadow transitioned. `isolation: isolate`
  // establishes a clean stacking context (the tint sits firmly behind the cards)
  // and `translateZ(0)` promotes the subtree to its own layer so it repaints
  // completely rather than leaving stale translucent pixels. Milestone bodies
  // (opaque background) are unaffected — this is scoped to the holding area.
  position: relative;
  isolation: isolate;
  transform: translateZ(0);
}

.unassigned-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.unassigned-title {
  font-size: 0.82rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--matou-muted-foreground);
}

.unassigned-count {
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 10px;
  background: var(--matou-muted);
  color: var(--matou-muted-foreground);
  font-size: 0.72rem;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.unassigned-hint {
  font-size: 0.8rem;
  color: var(--matou-muted-foreground);
  margin: 6px 0 12px;
  line-height: 1.5;
}

.unassigned-section .contributions-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 12px;
}

.unassigned-section .add-contribution-row {
  margin-top: 8px;
}

.unassigned-section .add-contribution-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  border: 1px dashed var(--matou-border);
  border-radius: var(--matou-radius-sm);
  background: transparent;
  cursor: pointer;
  font-size: 0.82rem;
  color: var(--matou-muted-foreground);
  transition: all 0.12s ease;

  &:hover {
    border-color: var(--matou-primary);
    color: var(--matou-primary);
  }
}

.archived-section {
  margin-top: 16px;
}

.archived-header {
  cursor: pointer;
  user-select: none;
  border-radius: var(--matou-radius-sm);

  &:hover .unassigned-title {
    color: var(--matou-foreground);
  }
}

.archived-expand-icon {
  width: 16px;
  height: 16px;
  color: var(--matou-muted-foreground);
  transition: transform 0.15s ease;

  &.rotated {
    transform: rotate(180deg);
  }
}

.archived-list {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.archived-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 10px;
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius-sm);
  font-size: 0.85rem;
  color: var(--matou-muted-foreground);
}

.unassigned-section .add-icon {
  width: 14px;
  height: 14px;
}

// ── Assign dialog ────────────────────────────────────────────────────────────

.assign-dialog {
  min-width: 460px;
  max-width: 540px;

  @media (max-width: 767px) {
    min-width: 0;
    width: 100%;
    max-width: 100%;
  }
}

.assign-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-height: 60vh;
  overflow-y: auto;
}

.assign-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.assign-section-label {
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--matou-muted-foreground);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.assign-mode-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.assign-mode-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 16px 12px;
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius-sm, 8px);
  background: var(--matou-card);
  cursor: pointer;
  font-size: 0.85rem;
  font-weight: 500;
  color: var(--matou-muted-foreground);
  transition: all 0.12s ease;

  &:hover {
    border-color: var(--matou-accent);
    background: var(--matou-secondary);
  }

  &.active {
    border-color: var(--matou-primary);
    background: color-mix(in srgb, var(--matou-primary) 6%, transparent);
    color: var(--matou-primary);
  }
}

.assign-member-list {
  max-height: 240px;
  overflow-y: auto;
}

.assign-member-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border: 1px solid var(--matou-border);
  border-radius: var(--matou-radius-sm, 8px);
  cursor: pointer;
  transition: all 0.12s ease;

  &:hover {
    border-color: var(--matou-accent);
    background: var(--matou-secondary);
  }

  &.selected {
    border-color: var(--matou-primary);
    background: color-mix(in srgb, var(--matou-primary) 6%, transparent);
  }
}

.assign-member-name {
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--matou-foreground);
}

.assign-member-note {
  font-size: 0.75rem;
  color: var(--matou-muted-foreground);
  margin-top: 2px;
}

.assign-empty {
  text-align: center;
  padding: 16px;
  color: var(--matou-muted-foreground);
  font-size: 0.85rem;
}

.assign-actions {
  display: flex;
  gap: 8px;
  padding-top: 8px;
}

.assign-action-btn {
  flex: 1;
}

.create-plan-actions {
  display: flex;
  gap: 8px;
  padding-top: 8px;
}

.create-plan-btn {
  flex: 1;
}

// ── Discussion / comments ──────────────────────────────────────────────────
.empty-discussion {
  text-align: center;
  padding: 20px;
  background: var(--matou-secondary);
  border-radius: var(--matou-radius-sm);
  color: var(--matou-muted-foreground);
  font-size: 0.9rem;
  margin-bottom: 12px;
}

.comments-list {
  margin-bottom: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.comment-row {
  display: flex;
  justify-content: flex-start;

  &--mine {
    justify-content: flex-end;
  }
}

.comment-card {
  background: var(--matou-secondary);
  border: 1px solid var(--matou-border);
  border-radius: 12px 12px 12px 4px;
  padding: 12px;
  max-width: 80%;

  &--mine {
    background: var(--matou-primary-light);
    border-color: rgba(37, 99, 235, 0.15);
    border-radius: 12px 12px 4px 12px;
  }
}

.comment-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.comment-author {
  font-size: 0.85rem;
  font-weight: 500;
}

.comment-time {
  font-size: 0.75rem;
  color: var(--matou-muted-foreground);
}

.comment-text {
  font-size: 0.9rem;
  color: var(--matou-muted-foreground);
  margin: 0;
  line-height: 1.5;
  white-space: pre-wrap;
}

.comment-input-row {
  display: flex;
  gap: 8px;
  align-items: flex-end;
  margin-top: 12px;
}
</style>
