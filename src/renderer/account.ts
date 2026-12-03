/**
 * The one honest sign-in reason, shared by every account-shaped affordance this build
 * keeps. The editor's title-bar avatar was removed with the toolbar cleanup — this build
 * has no account backend, so the icon was a dead entry point. The Agent panel's
 * "250 free credits" button still points here instead of opening a sign-in flow that
 * cannot exist.
 */
export const NO_BACKEND =
  'Sign-in isn’t available in this build: there is no Palmier account backend to reach.'
