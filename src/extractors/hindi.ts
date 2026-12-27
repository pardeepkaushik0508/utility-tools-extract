/** Spellings of one word differ between notices and between PDF fonts; this makes them equal. */
const normalize = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\u093c/g, '') // Nukta
    .replace(/[\u0919\u091e\u0923\u0928\u092e]\u094d(?=[\u0915-\u092e])/g, '\u0902') // न्त, म्ब: ंत, ंब
    .replace(/\u0901/g, '\u0902')
    .replace(/[\u200c\u200d]/g, '');

const DATE = '(?:तिथि|तारीख|दिनांक)';
const APPLY = '(?:ऑनलाइन )?(?:आवेदन|पंजीकरण|पंजीयन)(?:[- ]?(?:पत्र|फॉर्म))?';
/** In order: a longer phrase comes before the shorter ones inside it. */
const PHRASES: [string, string][] = [
  [`${APPLY}(?: [^ :|]+){0,2} की अंतिम ${DATE}`, 'application last date'],
  [
    `${APPLY}(?: [^ :|]+){0,2} की (?:प्रारंभिक|आरंभिक|प्रारंभ|आरंभ|शुरुआती) ${DATE}`,
    'application start date',
  ],
  [`${APPLY} (?:प्रारंभ|आरंभ|शुरू)(?: होने| करने)?(?: की)? ${DATE}`, 'application start date'],
  [`(?:आवेदन |परीक्षा )?शुल्क(?: [^ :|]+){0,2} की अंतिम ${DATE}`, 'fee last date'],
  [`परीक्षा(?: की)? ${DATE}`, 'examination date'],
  [`(?:विज्ञापन|अधिसूचना)(?: जारी (?:होने|करने))?(?: की)? ${DATE}`, 'date of notification'],
  [`अंतिम ${DATE}`, 'last date'],
  ['विज्ञापन (?:संख्या|क्रमांक|क्र\\.?|सं\\.?)', 'advertisement number'],
  ['कुल (?:पदों की संख्या|पद संख्या|पद|रिक्तियां|रिक्ति|रिक्त पद)', 'total posts'],
  ['(?:पदों की(?: कुल)? संख्या|पद संख्या|रिक्तियों की संख्या)', 'number of posts'],
  ['पद(?:ों)? का नाम|पदनाम', 'name of post'],
  ['विभाग का नाम', 'name of department'],
  ['न्यूनतम (?:आयु|उम्र)(?: सीमा)?', 'minimum age'],
  ['अधिकतम (?:आयु|उम्र)(?: सीमा)?', 'maximum age'],
  ['आयु(?: सीमा)?', 'age limit'],
  ['वेतनमान', 'pay scale'],
  ['वेतन स्तर|पे[- ]?(?:लेवल|मैट्रिक्स लेवल)', 'pay level'],
  ['(?:न्यूनतम |अनिवार्य )?(?:शैक्षणिक |शैक्षिक )?(?:योग्यता|अर्हता)', 'educational qualification'],
  ['चयन (?:प्रक्रिया|प्रणाली|विधि)', 'selection process'],
  ['(?:आवेदन|परीक्षा|पंजीकरण) शुल्क', 'application fee'],
  ['कोई शुल्क नहीं|निशुल्क|निःशुल्क|शून्य', 'nil'],
  ['(?:अत्यंत|अति) पिछड़ा वर्ग', 'ebc'],
  ['अन्य पिछड़ा वर्ग|ओबीसी', 'obc'],
  ['आर्थिक रूप से (?:कमजोर|पिछड़ा) वर्ग|ईडब्ल्यूएस', 'ews'],
  ['अनुसूचित जनजाति|एसटी', 'st'],
  ['अनुसूचित जाति|एससी', 'sc'],
  ['अनारक्षित|सामान्य(?: वर्ग)?', 'ur'],
  ['महिला(?:एं)?', 'female'],
  ['दिव्यांग(?:जन)?', 'pwd'],
  ['क्र(?:मांक)?\\.? ?सं(?:ख्या)?\\.?|क्रमांक', 's no'],
  ['कुल|योग', 'total'],
  ['वर्ष|साल', 'years'],
  ['रुपये|रुपए|रुपया|रु\\.?', 'rs'],
  ['एवं|तथा|और', 'and'],
  ['से अधिक नहीं', 'not exceeding'],
  ['से', 'to'],
  ['जनवरी', 'january'],
  ['फरवरी', 'february'],
  ['मार्च', 'march'],
  ['अप्रैल', 'april'],
  ['मई', 'may'],
  ['जून', 'june'],
  ['जुलाई', 'july'],
  ['अगस्त', 'august'],
  ['सितंबर', 'september'],
  ['अक्टूबर|अक्तूबर', 'october'],
  ['नवंबर', 'november'],
  ['दिसंबर', 'december'],
];
const COMPILED = PHRASES.map(
  ([hindi, english]) =>
    [
      new RegExp(`(?<![\\p{L}\\p{M}])(?:${normalize(hindi)})(?![\\p{L}\\p{M}])`, 'gu'),
      english,
    ] as const,
);

export const asciiDigits = (text: string) =>
  text.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966));

/**
 * Replaces the Hindi labels, months and digits this service knows by the English ones its rules are
 * written for. Only for recognising text: what a record quotes stays as it was published.
 */
export function english(text: string): string {
  if (!/[\u0900-\u097f]/.test(text)) return text;
  return COMPILED.reduce(
    (result, [pattern, word]) => result.replace(pattern, word),
    asciiDigits(normalize(text)),
  );
}
