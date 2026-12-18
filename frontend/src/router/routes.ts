import type { RouteRecordRaw } from 'vue-router';

const routes: RouteRecordRaw[] = [
  {
    path: '/',
    component: () => import('layouts/OnboardingLayout.vue'),
    children: [
      {
        path: '',
        name: 'onboarding',
        component: () => import('pages/OnboardingPage.vue'),
      },
    ],
  },
  {
    path: '/dashboard',
    component: () => import('layouts/DashboardLayout.vue'),
    children: [
      {
        path: '',
        name: 'dashboard',
        component: () => import('pages/DashboardPage.vue'),
      },
      {
        path: 'settings',
        name: 'account-settings',
        component: () => import('pages/AccountSettingsPage.vue'),
      },
      {
        // "Sign-in sites you trust" — the known-doors management screen
        // (idss #1492 story 19, #535, WS-A3).
        path: 'signin-sites',
        name: 'signin-sites',
        component: () => import('pages/SigninSitesPage.vue'),
      },
      ...(__KIT_CHAT__
        ? [
            {
              path: 'chat',
              name: 'chat',
              component: () => import('pages/ChatPage.vue'),
            },
          ]
        : []),
      {
        path: 'wallet',
        name: 'wallet',
        component: () => import('pages/WalletPage.vue'),
      },
      ...(__KIT_NOTICES__
        ? [
            {
              path: 'activity',
              name: 'activity',
              component: () => import('pages/ActivityPage.vue'),
            },
          ]
        : []),
      {
        // The Roles & Permissions page merged into Community Settings; keep old
        // links working.
        path: 'roles',
        redirect: { name: 'community-settings' },
      },
      {
        path: 'community-settings',
        name: 'community-settings',
        component: () => import('pages/Dashboard/CommunitySettingsPage.vue'),
      },
      ...(__KIT_PROJECTS__
        ? [
            {
              path: 'projects',
              name: 'projects',
              component: () => import('pages/ProjectsPage.vue'),
            },
            {
              path: 'projects/:id',
              name: 'project-detail',
              component: () => import('pages/Projects/ProjectDetailPage.vue'),
            },
          ]
        : []),
      ...(__KIT_PROPOSALS__
        ? [
            {
              path: 'proposals',
              name: 'proposals',
              component: () => import('pages/ProposalsPage.vue'),
            },
            {
              path: 'proposals/:id',
              name: 'proposal-detail',
              component: () => import('pages/ProposalDetailPage.vue'),
            },
          ]
        : []),
      // Contributions rides on projects (#620): a contribution belongs to a
      // project's implementation plan, so with `projects` off the module is
      // absent and a deep link or notification to it redirects to the
      // dashboard rather than opening an orphaned page.
      ...(__KIT_PROJECTS__
        ? [
            {
              path: 'contributions',
              name: 'contributions',
              component: () => import('pages/Contributions/ContributionsPage.vue'),
            },
            {
              path: 'contributions/:id',
              name: 'contribution-detail',
              component: () => import('pages/Contributions/ContributionDetailPage.vue'),
            },
          ]
        : [
            { path: 'contributions', redirect: { name: 'dashboard' } },
            { path: 'contributions/:id', redirect: { name: 'dashboard' } },
          ]),
    ],
  },
  {
    path: '/setup',
    component: () => import('layouts/OnboardingLayout.vue'),
    children: [
      {
        path: '',
        name: 'setup',
        component: () => import('pages/SetupPage.vue'),
      },
    ],
  },
  {
    path: '/community-guidelines',
    component: () => import('layouts/OnboardingLayout.vue'),
    children: [
      {
        path: '',
        name: 'community-guidelines',
        component: () => import('pages/CommunityGuidelinesPage.vue'),
      },
    ],
  },
  {
    path: '/privacy-policy',
    component: () => import('layouts/OnboardingLayout.vue'),
    children: [
      {
        path: '',
        name: 'privacy-policy',
        component: () => import('pages/PrivacyPolicyPage.vue'),
      },
    ],
  },
  {
    // The wallet's approve card (idss #1492, #531). Reached when the scanner
    // reads a `matou://signin` code or the OS opens one; the link's params ride
    // the query string. Standalone (no dashboard chrome) so it works as a door.
    path: '/signin',
    name: 'signin-approve',
    component: () => import('pages/SigninApprovePage.vue'),
  },
  {
    // "This sign-in link is for another community" (#893, idss #2647). Reached
    // only when the OS opens this app with a `matou://signin` link whose door
    // is not this app's community — every branded kit claims the one
    // `matou://` scheme, so the OS may open the wrong app. A code scanned or
    // pasted inside the app goes to the approve route instead (first contact).
    path: '/signin/other-community',
    name: 'signin-foreign',
    component: () => import('pages/SigninForeignPage.vue'),
  },
  // Always leave this as last one
  {
    path: '/:catchAll(.*)*',
    component: () => import('pages/ErrorNotFound.vue'),
  },
];

export default routes;
