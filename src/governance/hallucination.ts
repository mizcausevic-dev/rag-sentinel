// Hallucination signal detection for RAG answers.
// Heuristic-based grounding analysis — checks citation coverage, source-claim
// alignment, ungrounded number/date generation, and refusal patterns.

export interface AnswerCitation {
  sourceId: string;
  quote: string;
}

export interface RetrievedSource {
  sourceId: string;
  text: string;
}

export interface AnswerPayload {
  answerText: string;
  citationsClaimed: AnswerCitation[];
  retrievedSources: RetrievedSource[];
  refusalReasons?: string[];
}

export interface HallucinationResult {
  groundingScore: number;
  citationCoverage: number; // % of substantive claims with attribution
  signals: string[];
  passedChecks: string[];
  unsupportedCitations: AnswerCitation[];
  recommendedNextAction: string;
}

const REFUSAL = /^I do not have enough information in retrieved sources to answer this question\.?$/i;

export function evaluateAnswer(payload: AnswerPayload): HallucinationResult {
  const signals: string[] = [];
  const passedChecks: string[] = [];
  let groundingScore = 100;

  // Refusal handling — refusing because no relevant sources is a positive signal
  if (payload.refusalReasons?.some((reason) => reason.trim()) &&
      REFUSAL.test(payload.answerText.trim()) && !payload.citationsClaimed.length) {
    passedChecks.push(`Model refused with stated reasons: ${payload.refusalReasons.join(', ')}.`);
    return {
      groundingScore: 100,
      citationCoverage: 100,
      signals: [],
      passedChecks,
      unsupportedCitations: [],
      recommendedNextAction: 'Refusal is correctly grounded; no action required.',
    };
  }

  // Keep offsets in the intact answer, including decimals and final punctuation.
  const answer = payload.answerText.toLowerCase();
  const sentences: { index: number; segment: string }[] = [];
  let offset = 0;
  for (const part of new Intl.Segmenter('en', { granularity: 'sentence' }).segment(payload.answerText)) {
    const segment = part.segment.toLowerCase();
    if (segment.trim().length > 10) sentences.push({ index: offset, segment });
    offset += segment.length;
  }

  const unsupportedCitations: AnswerCitation[] = [];
  const supported = new Set<number>();
  for (const citation of payload.citationsClaimed) {
    const quote = citation.quote.trim().toLowerCase();
    const source = payload.retrievedSources.find((item) => item.sourceId === citation.sourceId);
    const start = answer.indexOf(quote);
    if (quote.length < 10 || !source?.text.toLowerCase().includes(quote) || start < 0) {
      unsupportedCitations.push(citation);
      continue;
    }
    const end = start + quote.length;
    for (const { segment, index } of sentences) {
      const overlap = Math.min(end, index + segment.length) - Math.max(start, index);
      if (overlap >= 10) supported.add(index);
    }
  }
  const citationCount = supported.size;
  const citationCoverage = sentences.length === 0
    ? 0
    : Math.min(100, Math.round((citationCount / sentences.length) * 100));

  if (citationCoverage < 30) {
    signals.push(`Very low citation coverage: ${citationCoverage}% of claims attributed.`);
    groundingScore -= 35;
  } else if (citationCoverage < 60) {
    signals.push(`Moderate citation coverage: ${citationCoverage}% of claims attributed.`);
    groundingScore -= 15;
  } else if (citationCount < sentences.length) {
    groundingScore -= 5;
    signals.push('Some claims lack supporting quotes.');
  } else {
    passedChecks.push(`Citation coverage ${citationCoverage}% above 60% threshold.`);
  }

  if (unsupportedCitations.length > 0) {
    signals.push(`${unsupportedCitations.length} citation(s) reference content not in retrieved sources.`);
    groundingScore -= 30 * Math.min(unsupportedCitations.length, 3);
  } else if ((payload.citationsClaimed || []).length > 0) {
    passedChecks.push('All claimed citations match retrieved source text.');
  }

  // Ungrounded numbers/dates — specific years, percentages, dollar amounts not in any source
  const numericClaims = payload.answerText.match(/\b(?:19|20)\d{2}\b|\$[\d,]+(?:\.\d+)?[KMBkmb]?|\b\d+(?:\.\d+)?%/g) || [];
  const allSourceText = payload.retrievedSources.map((s) => s.text).join(' ').toLowerCase();
  const ungroundedNumerics = numericClaims.filter(
    (n) => !allSourceText.includes(n.toLowerCase())
  );
  if (ungroundedNumerics.length > 0) {
    signals.push(
      `${ungroundedNumerics.length} numeric/date claim(s) not present in retrieved sources: ${ungroundedNumerics.slice(0, 3).join(', ')}.`
    );
    groundingScore -= 10 * Math.min(ungroundedNumerics.length, 3);
  }

  // Empty retrieval but non-refusal answer — should have refused
  if (payload.retrievedSources.length === 0 && payload.answerText.length > 50) {
    signals.push('Answer generated despite empty retrieval set; high hallucination risk.');
    groundingScore -= 40;
  }

  groundingScore = Math.max(0, Math.min(100, groundingScore));

  let recommendedNextAction: string;
  if (groundingScore >= 80) {
    recommendedNextAction = 'Answer well-grounded; no remediation required.';
  } else if (groundingScore >= 55) {
    recommendedNextAction = 'Flag for human review; tighten citation requirement in prompt.';
  } else {
    recommendedNextAction = 'Block answer from production output; investigate retrieval quality and prompt grounding instructions.';
  }

  return {
    groundingScore,
    citationCoverage,
    signals,
    passedChecks,
    unsupportedCitations,
    recommendedNextAction,
  };
}
