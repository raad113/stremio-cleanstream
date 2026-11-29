/**
 * Category fixes for imported skip data.
 *
 * VideoSkip files often file nudity under "sex". A scene is nudity when its
 * description names nudity and nothing sexual, unclear or merely spoken:
 *   "male rear nudity", "topless females"         -> nudity
 *   "Sex scene ... with nudity", "implied nudity",
 *   "a comment about nude beaches", '"butt"'       -> stay as they are
 */
const NUDITY = /nud|naked|topless|frontal|bare (butt|breast|chest|bottom|back)|bare buttocks|\bbreasts?\b/i;
const NOT_NUDITY = /\bsex|kiss|making love|make love|intercourse|thrust|moan|orgasm|grop|fondl|foreplay|sensual|erotic|arous|caress|masturbat|press|touch|squeez|lick|bed\b|couple|\bno\b|\bnot\b|implied|near nud|comment|talk|joke|mention|refer|word|says|said|discuss|sarcas|"/i;

/** True when a "sex" scene's description says it is really nudity. */
function looksLikeNudity(comment) {
  if (typeof comment !== 'string' || !comment) return false;
  return NUDITY.test(comment) && !NOT_NUDITY.test(comment);
}

/** The category to store for an imported scene. */
function fixImportedCategory(category, comment) {
  return category === 'sex' && looksLikeNudity(comment) ? 'nudity' : category;
}

module.exports = { looksLikeNudity, fixImportedCategory };
