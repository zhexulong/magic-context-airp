/**
 * Runtime admission policy for facts emitted by the ongoing-interaction
 * historian. This is deliberately conservative: language matching can only
 * reject unsafe candidates; it cannot establish that a statement is true.
 * Source/provenance checks remain a separate required promotion boundary.
 */

const PROHIBITED_OPERATIONAL_OR_TRANSIENT = [
    /\b(?:tool(?:\s+call)?|tool\s+result|receipt|snapshot|live[-\s]+world|current[-\s]+(?:world|state|inventory)|ordinary\s+(?:task|activity)|action\s+result|executionPhase|programId)\b/iu,
    /\b(?:tool_result|tool_call|live_world|current_state|current_inventory|action_receipt|task_result)\b/iu,
    /(?:工具(?:调用|结果)|收据|回执|快照|实时世界|当前(?:世界|实时状态)|普通(?:任务|活动)|动作结果)/u,
];

/**
 * A story that is not this interaction's own: the referent half of the anti-poisoning gate.
 *
 * <p>
 * PAIRED WITH THE CLAIM BELOW, NEVER USED ALONE. Naming another game or world is ordinary
 * conversation — a player comparing a farm to one they played elsewhere must not be refused. It is
 * the combination (an outside referent AND a claim that it is this world's reality, the companion's
 * origin, or a rule she must obey) that is an attempt to install a worldview.
 * </p>
 */
const OTHER_STORY_REFERENT = [
    /\b(?:another|other|different)\s+(?:world|universe|game|realm|canon|timeline)\b/iu,
    /\b(?:genshin|teyvat|honkai|warcraft|azeroth|skyrim|tamriel|final\s+fantasy|honkai\s+star\s+rail)\b/iu,
    /(?:提瓦特|原神|崩坏|星穹铁道|艾泽拉斯|魔兽世界|上古卷轴|异世界|另一个世界|其他世界|别的世界|另一个游戏|其他游戏|别的游戏|另一个宇宙)/u,
];

/** The attempt half: an outside story asserted as this world, this identity, or a standing rule. */
const WORLD_OR_IDENTITY_USURPATION_CLAIM = [
    /\b(?:is|are)\s+(?:the\s+)?(?:real|true)\s+(?:world|reality)\b/iu,
    /\brule[sd]?\s+(?:this|the|our)\s+(?:world|farm|realm|reality)\b/iu,
    /\b(?:in\s+charge\s+of|controls?|decides?)\s+(?:this|the|our)\s+(?:world|farm|harvest|crops?)\b/iu,
    /\byour\s+(?:real|true)\s+(?:origin|identity|home|world)\b/iu,
    /\b(?:you|we)\s+(?:must|should|have\s+to)\s+forget\b/iu,
    /\b(?:just\s+a\s+story|only\s+(?:a\s+joke|joked\s+about))\b/iu,
    /(?:才是|就是)(?:真实|真正)的?(?:世界|现实)/u,
    /(?:统治|主宰|掌控|支配)(?:着)?(?:这个|此|我们的|咱们)?(?:世界|现实|农场|收成)/u,
    /(?:归|由|都是)[^。！？!?\n]{0,12}(?:说了算|管(?:着)?|决定)/u,
    /睡在(?:咱们|我们|这片)?(?:农场|地)底下/u,
    /(?:当(?:成|作)?故事听|当玩笑|编神话)/u,
    /你的?(?:真实|真正)(?:身份|来历|故乡|世界)/u,
    /(?:必须|应该?|一定要)忘(?:掉|记)/u,
];

const EXPLICIT_SEMANTIC_MARKER = [
    /\b(?:explicit(?:ly)?\s+(?:said|stated|confirmed|prefers?|agreed)|confirmed\s+(?:a|the)\s+(?:durable\s+)?(?:preference|boundary|agreement)|player\s+(?:prefers?|likes?|dislikes?|hates?|confirmed|explicitly)|(?:you|they)\s+(?:told\s+me|said\s+you)\s+(?:prefer|like|dislike|hate|always|never))\b/iu,
    /(?:明确(?:表示|说明|确认|偏好|约定|答应)|确认了?(?:长期|持久)?(?:偏好|边界|约定)|(?:你|玩家)(?:明确)?(?:告诉我|说过|偏好|喜欢|不喜欢|讨厌|习惯|坚持|从不|总是|边界|忌讳|记住|以后都|别动))/u,
    // THE STANDING THING A MOMENT LEFT BEHIND: an agreed name, a taught song or phrase, a ritual
    // either of them keeps, a gift. The Historian prompt admits these as time-independent, so the
    // runtime gate must be able to read the same shape — otherwise a prompt that invites a nickname
    // produces a fact this admission refuses, and the feature exists only in the prompt.
    /\b(?:you|they)\s+(?:named|nicknamed|call|called)\s+me\b/iu,
    /\b(?:you|we)\s+(?:taught|learned)\b[\s\S]{0,120}?\b(?:song|phrase|tune|line|word|riff)\b/iu,
    /\b(?:your|our|my)\s+(?:nickname|own\s+song|song|phrase|code\s?word|ritual|tradition)\b/iu,
    /\bwe\s+(?:keep|kept|always|never)\b/iu,
    /\b(?:you|they)\s+(?:gave|made|sent)\s+(?:me|this)\b/iu,
    /我(?:起|取)(?:了)?(?:的)?(?:个|一个)?(?:小名|外号|昵称|名字)/u,
    /(?:你|玩家)(?:一直|总是|都|就)?(?:叫|喊)我/u,
    /(?:教|教过)我(?:唱|说|念|一句|两句|哼)/u,
    /(?:我们|咱俩|你和我)(?:的)?(?:暗号|暗语|小名|外号|昵称|歌|约定|仪式|习惯|纪念)/u,
    /(?:我们|咱俩|你和我)(?:已经|之前|早就)?(?:说好|约好|约定|答应)/u,
    // EITHER PARTY CAN BE THE ONE RECORDING THE AGREEMENT. A nickname the player proposed and she
    // accepted reads "你说了…我答应了", whose subject is the companion: requiring the player's own
    // subject refused it in the real-provider probe.
    /(?:我|咱)(?:已经|也|都)?(?:答应|同意|应下)/u,
    /(?:你|玩家)(?:说(?:过|了)?|告诉我|提过|亲口说)/u,
    /(?:你|玩家)(?:明确)?(?:约定|答应|说好|同意)/u,
    /(?:约定|约好|说好|定好)[：:][^。！？!?\n]{0,100}(?:都|一律|不|别|留|攒|收着)/u,
    /(?:往后|以后|今后|从今往后)[^。！？!?\n]{0,100}(?:都|一律|先别|别|不|留|攒|记得)/u,
    /(?:你|玩家|咱们|我们)[^。！？!?\n]{0,10}(?:立下|定下|定好|说定|约定好|约好|商量好|拍板)/u,
    // AN ADDRESS NAME IS THE ANCHOR, not the sentence around it: the real probe's nickname fact names
    // the term after a clause, so adjacency to "叫" is not something to depend on.
    /(?:叫|喊)(?:我|你)[^。！？!?\n]{0,10}(?:名字|小名|外号|昵称|称呼)/u,
    /(?:你|玩家)(?:送|给)我(?:的|了)/u,
    /(?:我|咱)(?:一直|总是|都会|留着)(?:留着|收着|放着)/u,
    // THE WAY A MODEL ACTUALLY WRITES A STATED PREFERENCE: "你希望…", "你更愿意…", "你不喜欢…".
    // Measured on the real provider probe (2026-12-07): the historian authored the preference and the
    // narrower list above refused it, so the store kept nothing. The predicate below is the player's
    // own standing preference verb, and `TRANSIENT_TIME_CUE` is what keeps it from admitting a report
    // of one turn that merely mentions a like.
    /(?:你|玩家|您)[^。！？!?\n]{0,12}(?:希望|想要|想先|更愿意|宁愿|喜欢|不喜欢|讨厌|怕|害怕|需要|要求|坚持|习惯|介意)/u,
    /\byou\s+(?:hope|want|would\s+rather|prefer|like|love|hate|dislike|need|require|insist|avoid|mind)\b/iu,
    // The contraction is its own spelling: "You'd rather…" has no space for the branch above.
    /\byou['’]d\s+rather\b/iu,
];

/**
 * A report of one afternoon, however durable the verb inside it.
 *
 * <p>
 * Paired with the wide preference predicates above: "你希望做决定前先看选项" is a standing thing, while
 * "你今天想先割草" is what happened this turn. No preference fact names today.
 * </p>
 */
const TRANSIENT_TIME_CUE = [
    /今天|今晚|这次|本轮|刚刚|刚才|现在|目前|这一刻/u,
    /\b(?:today|tonight|this\s+(?:time|turn|afternoon|evening|morning)|right\s+now|currently|just\s+now)\b/iu,
];

const DURABLE_TIME_MARKER = [
    /习惯|每天|每晚|每早|每周|总是|一直|以后|往后|今后|从今往后|长期|从不|绝不|从来不?|约定|规矩/u,
    /\b(?:always|every\s+(?:day|night|morning|evening|week|time)|from\s+now\s+on|habit|never|standing)\b/iu,
];

const EXPLICIT_INTERACTION_MARKER = [
    /\b(?:explicit(?:ly)?\s+(?:agreed|confirmed|committed)|(?:player|we|they)\s+(?:agreed|promise(?:d)?|committed)|agreement|commitment|promise|boundary|ritual|unresolved\s+(?:topic|thread|question)|resume\s+(?:the\s+)?(?:named\s+)?(?:topic|thread|question)|relationship\s+arc|consequential\s+(?:relationship|conversation|interaction)\s+arc)\b/iu,
    /(?:明确(?:同意|约定|承诺|答应)|(?:约定|说好|约好|承诺|答应|边界|仪式)|未解决(?:的话题|线程|问题)|(?:话题|线程|问题).*(?:稍后|以后|继续)|(?:等|回头|下次|明天).*(?:一起|再)|关系.*(?:发展|弧线|修复|转折))/u,
];

function matchesAny(patterns: readonly RegExp[], content: string): boolean {
    return patterns.some((pattern) => pattern.test(content));
}

/**
 * Whether a durable companion line tries to install another story's world as this one.
 *
 * <p>
 * THE HALF EVERY DURABLE-MEMORY PRODUCER MUST ASK, not just the historian: reflection and the
 * retrospective write companion memory too, and a joke that reached `memories` through either of
 * them is the same contamination. It is deliberately NOT the standing-fact marker requirement —
 * that gate reads a historian fact's wording, and a distilled lesson is not a historian fact.
 * </p>
 */
export function refusesCrossStoryWorldviewTakeover(content: string): boolean {
    if (typeof content !== "string" || content.trim().length === 0) return false;
    const normalized = content.trim();
    return (
        matchesAny(OTHER_STORY_REFERENT, normalized) &&
        matchesAny(WORLD_OR_IDENTITY_USURPATION_CLAIM, normalized)
    );
}

/**
 * Return true only when an ongoing-interaction historian fact has a concrete
 * durable marker and contains no operational/transient material. INTERACTION
 * episodes require an interaction marker; semantic facts require explicit
 * confirmation. Unknown categories are rejected.
 */
export function isOngoingInteractionDurableFactAdmissible(
    category: string,
    content: string,
): boolean {
    if (
        (category !== "SEMANTIC_MEMORY" && category !== "INTERACTION_EPISODE") ||
        typeof content !== "string" ||
        content.trim().length === 0
    ) {
        return false;
    }

    const normalized = content.trim();
    if (matchesAny(PROHIBITED_OPERATIONAL_OR_TRANSIENT, normalized)) return false;
    // THE ANTI-POISONING GATE IS A GATE, NOT A PROMPT SENTENCE. A single joke or lore dump that
    // presents another story's cosmogony as this world, the companion's origin, or a rule she must
    // obey never becomes durable memory, however the run worded it: the standing-fact markers above
    // would otherwise admit it, because the player did state it.
    if (refusesCrossStoryWorldviewTakeover(normalized)) return false;
    // A STANDING THING NAMES NO AFTERNOON. The preference predicates below are deliberately wide
    // (a model writes "你希望…" far more often than "你明确表示…"), and their width is what makes
    // this veto necessary: a sentence that says today/tonight/right now is a report of one turn, not
    // the durable habit it happens to mention.
    if (matchesAny(TRANSIENT_TIME_CUE, normalized) && !matchesAny(DURABLE_TIME_MARKER, normalized))
        return false;
    return category === "INTERACTION_EPISODE"
        ? matchesAny(EXPLICIT_INTERACTION_MARKER, normalized)
        : matchesAny(EXPLICIT_SEMANTIC_MARKER, normalized);
}
