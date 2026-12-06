// The vocabulary a kind-of-work label may be made of (briefLabel.mjs `validateLabel`). A label is stored, counted and shown to the user, and it
// comes from a model that has read the whole brief — and the brief may hold a customer's name, a project codename or an injected instruction. So a
// label word that also appears in the brief must be a COMMON word: generic work vocabulary, never a name, a product or a place. A word that is
// not in the brief is not a leak and is allowed; a word that is in the brief and not in this list is rejected (the handoff isn't counted).
//
// These are plain words of software and office work, written as a vocabulary and not derived from any fixture: verbs, kinds of thing worked on,
// descriptive adjectives, time words, and the function words a short sentence needs. Listed once in their base form (stemmed on use, so
// "tests" and "testing" are both covered by "test"). Adding a word here is a deliberate act: it must be something no person or company owns.

/** Words a label may START with: a verb of work. (A label is "a verb plus the kind of thing".) */
export const VERBS = `
add adjust analyze annotate anonymize archive audit authenticate authorize automate backfill backup benchmark bootstrap build bump bundle cache
change check clean clarify collect combine compare compile configure consolidate containerize convert copy count cover create customize debug
declutter decommission decouple define delete deploy describe design detect diagnose disable discuss do document download draft edit enable
encrypt enforce enhance estimate evaluate examine expand explain explore export extend extract find finalize fix flag format generate gather
handle harden implement import improve index inspect install instrument integrate investigate keep label lint list load localize log maintain
map measure merge migrate minify mirror mock monitor move normalize notify optimize organize outline paginate parse patch plan polish port
prepare profile prototype provision publish rebuild record redact redesign reduce refactor release remove rename reorganize replace report
reproduce research resolve restore restructure retry reuse review revert revise rewrite roll rotate run sanitize scaffold schedule scope search
secure seed send separate set simplify split stabilize standardize start stop streamline structure summarize support sync tag tailor tidy
track translate transpile triage tune update upgrade upload validate verify version visualize wire wrap write
`.split(/\s+/).filter(Boolean);

/** Everything a label may say about a brief's own words: the verbs, plus these kinds of thing, descriptions, time words and small words. */
const NOUNS_AND_MORE = `
accessibility account action activity address admin administrator alert algorithm analysis analytics announcement api app application approval
archival archive article artifact asset attachment audio authentication authorization automation availability backend background backlog banner
baseline batch behavior billing blog bot branch brand browser budget bug build bundle button cache calculation calendar campaign capacity card
catalog certificate change changelog channel chart check checklist checkout ci class cleanup cli client cloud cluster code codebase column
command comment communication component compliance condition config configuration connection console constraint contact container content
context contribution contributor control convention conversation copy cost coverage crash credential csv cron currency customer dashboard data
database dataset date deadline decision default delivery dependency deployment description design desktop detail developer device diagram
directory discount disk display doc docker documentation domain draft driver e2e edge email embed empty end-to-end endpoint engine environment
error estimate event example exception experience export extension failure feature feed field file filter finance flow folder font footer
form format formatting framework frontend function gateway generator git guide guideline handler hardware header health helper history hook
host icon identifier image import importer incident index infrastructure input instruction instrumentation integration interface invoice
issue item job journal key keyboard language layout library license limit link lint list load locale localization lock log logging login
logo mail maintenance manual margin marketing media memory menu message metadata metric migration mobile mode model module monitoring
navigation network note notes notification null number object onboarding option order output overview package page pagination parameter
password patch payment performance permission pipeline plan platform plugin policy portal post preference presentation preview price
privacy process processing product profile project prompt property proposal protocol provider proxy pull query queue quota rate reader
readme recommendation record redirect reference registry regression release reminder renderer report repository request requirement resource
response result retention review role route router rule runner runtime sample schedule schema scope screen screenshot script sdk search
section security selection selector sequence server service session setting settings setup share sidebar signature signup site size
skill slack snapshot software source spec specification speed spreadsheet stack standard state statistic status step storage story stream
string structure style subscriber subscription summary support survey syntax system table tag target task team template terminology test
text theme thread ticket time timeout timestamp title toggle token tool topic tracking traffic transaction transcript translation tutorial
type unit update upload usage user utility validation value variable vendor version video view visual warning webhook website widget window
workflow worker workspace
end fail failing landing modal dialog popup round compact contribute trace tracing
accurate additional all alternative automatic available basic better broken clean clear common complete consistent correct current custom
daily dark data-driven default deprecated detailed different duplicate early easy empty existing external fast final first flaky frequent
full general generic global good hard high important incorrect initial internal large last late legacy light local long low main manual
many minor missing mobile modern monthly more most multiple nightly old open optional other outdated overall own partial past personal
poor possible previous primary private public quarterly quick rare ready recent recurring regular related relevant remote repeated required
safe same second secondary short simple slow small soft special stable standard structured temporary third unit unused useful valid weekly
whole yearly
monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december
a about above across after again all also an and any are as at be because been before being between both but by can could did does down during
each either every few for from get give go had has have he her here his how i if in into is it its just like make may me more most my need needs
no not of off on one only or other our out over please same she should so some such than that the their them then there these they this those
through to too two up us use used using very want was way we were what when where which while who will with without would you your
`.split(/\s+/).filter(Boolean);

export const COMMON = new Set([...VERBS, ...NOUNS_AND_MORE]);

/**
 * Words a SUMMARISED CORRECTION may use even when the conversation it summarises uses them too (checkupSummaries.mjs): how a person asks for work
 * to be done differently. Plain words nobody owns, listed in base form (stemmed on use). A correction word that occurs in the conversation and is in
 * neither this list nor `COMMON` is rejected, so a name, a product or a place can't ride into a summary.
 */
export const CORRECTION_WORDS = new Set(
  `
prefer want like dislike avoid skip stop start keep drop ask confirm check first before after instead rather less fewer more smaller larger shorter
longer simpler shorter brief short long detailed plain clear direct careful quick slow small big simple answer reply response explain question
clarify commit commits step steps small detailed summary summaries comment comments name names naming style format wording tone language order
sequence batch together separately one at-a-time own explicit implicit verbose terse concise careful carefully quietly proactive ownership
review approve approval permission without again repeat repeatedly always never often sometimes only also too much many enough extra unnecessary
needless noise noisy scope broader narrower wider narrow wide earlier later sooner soon wait waiting pause continue finish finished done unfinished
mistake wrong right correct incorrect redo undo revert rework fix fixed missing forgot forget remember assume assumption guess verify verified
touch modify bother interrupt evidence proof show shown tell told say said write written read understand understood think thought decide decided choose chose option options
`
    .split(/\s+/)
    .filter(Boolean),
);
