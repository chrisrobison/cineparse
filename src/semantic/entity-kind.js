// Character entity kinds (named | recurring | extra | crowd) and the label heuristic used when a model did not report one.
export const CROWD_WORDS = /\b(crowd|group of|groups of|people|pedestrians|audience|onlookers|bystanders|passers?-?by|extras|mob|patrons|customers|spectators|throng|workers|employees|citizens|villagers|students|guests|party-?goers|diners|guards)\b/i;
export const isCrowdLabel = (label) => CROWD_WORDS.test(String(label ?? ''));
/** effective kind of a character mention: the model's entity_kind, else a label heuristic ('crowd'), else null (= treated as recurring) */
export const kindOf = (ch) => ch.entity_kind ?? (isCrowdLabel(ch.label?.value) ? 'crowd' : null);
