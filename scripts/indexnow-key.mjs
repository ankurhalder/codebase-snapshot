/**
 * Public IndexNow key.
 *
 * IndexNow ownership is proved by serving this value at /<key>.txt, so the key is public by
 * design. It is shared between the site build and the notification script so the two cannot
 * disagree.
 */
export const INDEXNOW_KEY = "db51dcd95eefc2fecf15fbefbe7c6800";
