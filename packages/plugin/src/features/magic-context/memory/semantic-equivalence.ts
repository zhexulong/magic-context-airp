const CLAUSE_SPLIT = /[，,。.;；:：!?！？、\n]+/u;
const REPORT_FRAMING =
    /(?:你告诉我|我告诉你|你跟我说|我跟你说|我们说好|我们约定|说好了?|约好了?|约定了?|说定|讲好|商量好|you told me|i told you|we agreed)/giu;
const FILLER_PARTICLES = /[的了着呢吧啊嘛呀哦嗯啦哈哟哇咯嘞先]/gu;
const NEGATION_CUE =
    /(?:不|没|未|别(?!人)|甭|勿|莫)|(?:\b(?:not|no|never|without|don't|doesn't|didn't|can't|cannot|won't|nothing|none)\b)/iu;
const CHANGE_CUE =
    /(?:不再|改(?:喝|吃|穿|用|成|为|叫|做|看|种|养|住|去|爱|喜欢|泡|买|卖)|换成|变成|改掉|instead|no longer|not any ?more|used to|switch(?:ed)? to|change(?:d)? to)/iu;

const FRAMING_STOP_TOKENS = new Set([
    "我们",
    "你们",
    "他们",
    "她们",
    "咱们",
    "告诉",
    "诉我",
    "诉你",
    "你告",
    "我告",
    "以后",
    "后早",
    "早上",
    "上我",
    "我先",
    "先去",
    "上你",
    "你最",
    "最愿",
    "愿意",
    "意和",
    "一到",
    "什么",
    "怎么",
    "因为",
    "所以",
    "但是",
    "不过",
    "然后",
    "还有",
    "就是",
    "只是",
    "已经",
    "可以",
    "能够",
    "应该",
    "需要",
    "一个",
    "一下",
    "一些",
    "一样",
    "一直",
    "总是",
    "每次",
    "这里",
    "那里",
    "那边",
    "这边",
    "当时",
    "那时",
    "时候",
    "今天",
    "现在",
]);

interface StatementAnalysis {
    tokens: Set<string>;
    tokenPolarity: Map<string, Set<boolean>>;
    changeMarker: boolean;
    canonicalClauses: string[];
}

function canonicalizeClause(clause: string): string {
    return clause
        .replace(REPORT_FRAMING, "")
        .replace(FILLER_PARTICLES, "")
        .replace(/别(?!人)/gu, "不");
}

function tokensOfClause(canonical: string): Set<string> {
    const tokens = new Set<string>();
    for (const run of canonical.match(/\p{Script=Han}+/gu) ?? []) {
        if (run.length === 1) {
            if (!FRAMING_STOP_TOKENS.has(run)) tokens.add(run);
            continue;
        }
        for (let index = 0; index <= run.length - 2; index += 1) {
            const bigram = run.slice(index, index + 2);
            if (!FRAMING_STOP_TOKENS.has(bigram)) tokens.add(bigram);
        }
    }
    for (const word of canonical.match(/[a-z0-9]{2,}/gu) ?? []) {
        if (!FRAMING_STOP_TOKENS.has(word)) tokens.add(word);
    }
    return tokens;
}

function analyzeStatement(text: string): StatementAnalysis {
    const normalized = text.normalize("NFKC").toLowerCase();
    const clauses = normalized.split(CLAUSE_SPLIT).filter((clause) => clause.trim().length > 0);
    const tokens = new Set<string>();
    const tokenPolarity = new Map<string, Set<boolean>>();
    const canonicalClauses: string[] = [];

    for (const clause of clauses) {
        const canonical = canonicalizeClause(clause).replace(/[^\p{Script=Han}a-z0-9]+/gu, "");
        const clauseTokens = tokensOfClause(canonical);
        if (canonical.length > 0 && clauseTokens.size > 0) canonicalClauses.push(canonical);
        const negated = NEGATION_CUE.test(clause);
        for (const token of clauseTokens) {
            tokens.add(token);
            let polarities = tokenPolarity.get(token);
            if (!polarities) {
                polarities = new Set<boolean>();
                tokenPolarity.set(token, polarities);
            }
            polarities.add(negated);
        }
    }

    return {
        tokens,
        tokenPolarity,
        changeMarker: CHANGE_CUE.test(normalized),
        canonicalClauses,
    };
}

function hasShortAlignedSubstitution(analysisA: StatementAnalysis, analysisB: StatementAnalysis): boolean {
    if (analysisA.canonicalClauses.length !== analysisB.canonicalClauses.length) return false;
    for (let index = 0; index < analysisA.canonicalClauses.length; index += 1) {
        const clauseA = analysisA.canonicalClauses[index];
        const clauseB = analysisB.canonicalClauses[index];
        let prefix = 0;
        const prefixLimit = Math.min(clauseA.length, clauseB.length);
        while (prefix < prefixLimit && clauseA[prefix] === clauseB[prefix]) prefix += 1;

        let suffix = 0;
        const suffixLimit = Math.min(clauseA.length, clauseB.length) - prefix;
        while (
            suffix < suffixLimit &&
            clauseA[clauseA.length - 1 - suffix] === clauseB[clauseB.length - 1 - suffix]
        ) {
            suffix += 1;
        }

        const middleA = clauseA.slice(prefix, clauseA.length - suffix);
        const middleB = clauseB.slice(prefix, clauseB.length - suffix);
        if (middleA.length === 0 || middleB.length === 0) continue;
        if (Math.max(middleA.length, middleB.length) <= 4) return true;
    }
    return false;
}

export function areEquivalentOngoingSemanticMemories(a: string, b: string): boolean {
    const normalizedA = a.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
    const normalizedB = b.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
    if (normalizedA.length > 0 && normalizedA === normalizedB) return true;

    const analysisA = analyzeStatement(a);
    const analysisB = analyzeStatement(b);
    if (analysisA.changeMarker !== analysisB.changeMarker) return false;

    const shared: string[] = [];
    for (const token of analysisA.tokens) {
        if (analysisB.tokens.has(token)) shared.push(token);
    }
    if (shared.length < 4) return false;

    for (const token of shared) {
        const polaritiesA = analysisA.tokenPolarity.get(token);
        const polaritiesB = analysisB.tokenPolarity.get(token);
        if (!polaritiesA || !polaritiesB) continue;
        const bothPositive = polaritiesA.has(false) && polaritiesB.has(false);
        const bothNegative = polaritiesA.has(true) && polaritiesB.has(true);
        if (!bothPositive && !bothNegative) return false;
    }

    if (hasShortAlignedSubstitution(analysisA, analysisB)) {
        return false;
    }

    const minSize = Math.min(analysisA.tokens.size, analysisB.tokens.size);
    if (minSize === 0) return false;
    const unionSize = analysisA.tokens.size + analysisB.tokens.size - shared.length;
    const overlapRatio = shared.length / minSize;
    const unionRatio = shared.length / unionSize;
    return overlapRatio >= 0.42 || (unionRatio >= 0.5 && shared.length >= 6);
}
