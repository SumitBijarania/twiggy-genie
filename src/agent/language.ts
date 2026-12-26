/** Deterministic language helpers used by the runtime (not the LLM) for safety-critical decisions. */

const AFFIRM = /^(?:yes|yep|yeah|yup|y|sure|ok|okay|confirm|confirmed|go ahead|go for it|do it|place it|place the order|place order|order it|proceed|haan|han|ha|haan ji|kar do|kardo|theek hai|done)(?:\s+(?:please|pls|thanks|thank you|ji|confirm|confirmed|it|the order|order|kar do|karo|go ahead|now))*$/;
const NEGATE = /^(?:no|nope|nah|nahi|cancel|stop|don'?t|do not|never ?mind|not now|wait|hold on|abort)(?:\s+(?:please|thanks|thank you|it|that|the order|order))*$/;

const norm = (s: string) => s.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9'\s]/g, ' ').replace(/\s+/g, ' ').trim();

/** A pure yes. "yes but make it two" or "yes, and add a drink" are NOT affirmations: they edit the order and need a fresh preview. */
export const isPureAffirmation = (s: string) => AFFIRM.test(norm(s));
export const isPureNegation = (s: string) => NEGATE.test(norm(s));

export const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, dozen: 12, ek: 1, do: 2, teen: 3, char: 4, paanch: 5 };
export const parseCount = (w: string): number | undefined => (/^\d+$/.test(w) ? Number(w) : NUM_WORDS[w.toLowerCase()]);

export const STOPWORDS = new Set(['a','an','the','some','something','food','me','for','i','want','get','order','please','and','with','in','from','of','to','my','under','below','over','near','best','good','nice','any','item','items','dish','dishes','meal','am','im',"i'm",'is','it','that','this','can','you','could','would','like','need','give','have','just','also','too','no','not','without','allergic','allergy','allergies','arrives','arrive','minutes','minute','min','within','than','less','more','rs','rupees','inr']);
