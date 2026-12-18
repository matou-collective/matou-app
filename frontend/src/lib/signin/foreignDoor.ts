/**
 * Does a sign-in link belong to THIS community's app? (#893, idss #2647).
 *
 * Every branded kit's build claims the one `matou://` scheme, so when a member
 * presses "Have the app on this computer? Open it" on a community's sign-in
 * page the OS opens whichever community app registered the scheme last — which,
 * on a computer with more than one installed, may not be the community whose
 * page it is. The sign-in link already names its community: `door=` is the
 * community's own sign-in bridge URL and is cryptographically bound (ADR 0236
 * §5). So the receiving app can tell "this link is mine" from "this link is
 * another community's" by comparing the link's `door` against its own home door
 * (and any door the member has already trusted) — it just has to look.
 *
 * Ben's ruling on #893 (2026-12-13): compare the door to the home door and the
 * known doors; a link for another community is NOT answered with this app's own
 * approve card — the app says which community the link is for and that this app
 * is not that community's app. Ben's ruling of 2026-12-18 (option B): only the
 * OS deep-link handler (`useDeepLink`) asks this question. The in-app scanner
 * and paste (`useSigninScan`) do not — a member who opens this app and scans a
 * code chose the app, so an unmet door there keeps the first-contact prompt
 * (WS-A1, #535), which is also how the known doors grow past the home door.
 */

import { getSigninUrl } from 'src/lib/clientConfig';
import { useKnownDoorsStore, normalizeDoor } from 'src/stores/knownDoors';

/**
 * Whether a sign-in `door` belongs to this app's community — its home door, or
 * a door the member has already met and trusted. A door that is neither is
 * another community's: the app refuses it plainly rather than showing its own
 * approve card (#893).
 *
 * The home door is normally seeded into the known-doors store, but the approve
 * page seeds it on mount — AFTER the OS deep-link is routed — so at routing time
 * the store may not carry it yet. We therefore also resolve the home door
 * straight from the baked community descriptor (`getSigninUrl`, the same source
 * the page seeds from), comparing with the store's byte-for-byte door rule.
 * Never throws on member/OS input: a missing descriptor leaves the door foreign.
 */
export async function isDoorForThisApp(door: string): Promise<boolean> {
  const normalized = normalizeDoor(door);
  if (!normalized) return false;

  const known = useKnownDoorsStore();
  await known.load();
  // A door already met — the home door once seeded, or a trusted door — is this
  // app's. `isKnown` keys on the same normalized form.
  if (known.isHome(normalized) || known.isKnown(normalized)) return true;

  // Home may not be in the store yet when the deep link arrives — resolve it
  // from the descriptor, the way the approve page seeds it.
  try {
    const home = await getSigninUrl();
    if (home && normalizeDoor(home) === normalized) return true;
  } catch {
    /* no descriptor yet — fall through: the door is treated as foreign */
  }
  return false;
}
