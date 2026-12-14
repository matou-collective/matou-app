/**
 * Scanning a sign-in code from inside the wallet (idss spec #1492 story 10).
 *
 * The community's sign-in page shows a `matou://signin?…` QR; a signed-in
 * member scans it here and the wallet opens the approve card (WS-A2). This
 * reuses the same device scanner the pairing flow uses (`scanPairingQr` in
 * `src/lib/barcode.ts` — a generic QR read despite its name), so a sign-in code
 * is accepted beside the pairing link. On desktop / emulator / e2e there is no
 * camera, so a pasted link is routed the same way.
 *
 * The link → route-location mapping is a pure function (`signinLinkToLocation`)
 * so it is unit-testable without the scanner.
 */

import type { RouteLocationRaw, Router } from 'vue-router';
import { scanPairingQr, ScanUnavailableError } from 'src/lib/barcode';
import { parseSigninLink } from 'src/lib/signin/link';
import { isDoorForThisApp } from 'src/lib/signin/foreignDoor';

/**
 * Turn a `matou://signin?…` link into the approve-card route location, carrying
 * the link's fields as query params, or `null` when the text is not a sign-in
 * link.
 */
export function signinLinkToLocation(text: string): RouteLocationRaw | null {
  const ask = parseSigninLink(text);
  if (!ask) return null;
  return {
    name: 'signin-approve',
    query: {
      door: ask.door,
      present: ask.present,
      c: ask.challenge,
      ...(ask.schemas.length ? { s: ask.schemas.join(',') } : {}),
      ...(ask.community ? { name: ask.community } : {}),
      ...(ask.service ? { service: ask.service } : {}),
      // A control-panel code's two extras: the credential the door asks for
      // (#683) and what the code offers — a seat unlock, or an unlock (#688).
      // Dropping either would have the card answer a different ask than the one
      // the door made.
      ...(ask.credential ? { cred: ask.credential } : {}),
      ...(ask.offer ? { offer: ask.offer } : {}),
    },
  };
}

/**
 * The approve-card route carries a sign-in link's fields; the "this link is for
 * another community" route carries only the community name the link claimed, so
 * the refusal page can say which community the link is for (#893).
 */
export function foreignSigninLocation(community: string): RouteLocationRaw {
  return { name: 'signin-foreign', query: community ? { name: community } : {} };
}

/** The result of an attempted scan, for the caller to surface. */
export type ScanOutcome =
  | { status: 'navigated' }
  | { status: 'dismissed' }
  | { status: 'not-a-code' }
  // The scanned code is a well-formed sign-in link, but for another community's
  // app — not this app's home door or a trusted one (#893). Routed to the
  // refusal page naming the community; never this app's own approve card.
  | { status: 'foreign-door'; community: string }
  | { status: 'unavailable'; reason: 'unsupported' | 'permission-denied' }
  | { status: 'error' };

/**
 * Open the scanner, and on a `matou://signin` result navigate to the approve
 * card. Returns an outcome the caller can turn into copy (the scanner UI itself
 * is device-only; the paste fallback lives in the calling screen).
 */
export async function scanSigninCode(router: Router): Promise<ScanOutcome> {
  try {
    const text = await scanPairingQr();
    if (!text) return { status: 'dismissed' };
    return routeSigninText(router, text);
  } catch (err) {
    if (err instanceof ScanUnavailableError) {
      return { status: 'unavailable', reason: err.reason };
    }
    return { status: 'error' };
  }
}

/** Route a scanned/pasted sign-in link, or report it is not a code. A locked
 *  control panel's unlock is a sign-in code too — one that says it is an unlock
 *  (#688) — so it takes the same route to the same card. */
export async function routeSigninText(router: Router, text: string): Promise<ScanOutcome> {
  const trimmed = text.trim();
  const ask = parseSigninLink(trimmed);
  if (!ask) return { status: 'not-a-code' };

  // A sign-in link for another community's app is not answered with this app's
  // own approve card — the app says which community the link is for (#893).
  if (!(await isDoorForThisApp(ask.door))) {
    await router.push(foreignSigninLocation(ask.community));
    return { status: 'foreign-door', community: ask.community };
  }

  const location = signinLinkToLocation(trimmed);
  if (!location) return { status: 'not-a-code' };
  await router.push(location);
  return { status: 'navigated' };
}
