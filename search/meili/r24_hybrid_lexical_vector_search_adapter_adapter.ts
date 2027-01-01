import crypto from "node:crypto";
import type {
  HybridSearchHit,
  QuantizedVectorInt8,
} from "./r24_hybrid_lexical_vector_search_adapter_schema";

const DEFAULT_EMBEDDING_DIMS = 16;
const DEFAULT_BM25_K1 = 1.5;
const DEFAULT_BM25_B = 0.75;
const DEFAULT_RRF_K = 60;
const DEFAULT_TOP_K = 10;

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "with",
]);

export interface Bm25DocumentInput {
  docId: string;
  tokens: readonly string[];
}

export interface Bm25ScoreResult {
  docId: string;
  score: number;
}

export interface Bm25Options {
  k1?: number;
  b?: number;
}

export interface HybridIndexDocument {
  docId: string;
  title: string;
  content: string;
  tokens?: readonly string[];
  embedding?: readonly number[];
  metadata?: Record<string, unknown>;
}

export interface HybridRrfRankingParams {
  documents: readonly HybridIndexDocument[];
  query: string;
  queryEmbedding?: readonly number[];
  topK?: number;
  rrfK?: number;
  bm25Options?: Bm25Options;
}

/**
 * Lowercase alphanumeric tokenizer with stopword tolerance.
 * If all tokens are stopwords, keeps the raw alphanumeric tokens so queries
 * never collapse to empty unnecessarily.
 */
export function tokenizeText(text: string): string[] {
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
  if (raw.length === 0) return [];
  const filtered = raw.filter((t) => !STOPWORDS.has(t));
  return filtered.length > 0 ? filtered : raw;
}

/**
 * Deterministic L2-normalized semantic projection using SHA-256 character
 * trigrams when callers omit an explicit dense embedding.
 */
export function computeDeterministicEmbedding(
  text: string,
  dims = DEFAULT_EMBEDDING_DIMS,
): number[] {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  const vector = Array.from({ length: dims }, () => 0);
  if (normalized.length === 0 || dims <= 0) return vector;

  const grams: string[] = [];
  if (normalized.length < 3) {
    grams.push(normalized);
  } else {
    for (let i = 0; i <= normalized.length - 3; i++) {
      grams.push(normalized.slice(i, i + 3));
    }
  }

  for (const gram of grams) {
    const digest = crypto.createHash("sha256").update(gram, "utf8").digest();
    const bucket = digest[0] % dims;
    const sign = (digest[1] & 1) === 0 ? 1 : -1;
    const weight = 1 + digest[2] / 255;
    vector[bucket] += sign * weight;
  }

  let sumSq = 0;
  for (let i = 0; i < dims; i++) {
    sumSq += vector[i] * vector[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vector;
  return vector.map((v) => Number((v / norm).toFixed(6)));
}

/**
 * 8-bit symmetric scalar quantization into signed int8 range [-127, 127].
 */
export function quantizeVectorInt8(
  vector: readonly number[],
): QuantizedVectorInt8 {
  const dim = vector.length;
  if (dim === 0) {
    return { values: [], scale: 0, dim: 0 };
  }

  let maxAbs = 0;
  for (let i = 0; i < dim; i++) {
    const abs = Math.abs(vector[i]);
    if (abs > maxAbs) maxAbs = abs;
  }

  if (maxAbs === 0) {
    return {
      values: Array.from({ length: dim }, () => 0),
      scale: 0,
      dim,
    };
  }

  const scale = maxAbs / 127;
  const values = Array.from({ length: dim }, () => 0);
  for (let i = 0; i < dim; i++) {
    const q = Math.round(vector[i] / scale);
    values[i] = Math.max(-127, Math.min(127, q));
  }

  return { values, scale, dim };
}

/**
 * Computes cosine similarity directly on two int8-quantized vectors.
 * Symmetric scalar quantization factors cancel out in the cosine ratio.
 */
export function cosineSimilarityInt8(
  a: QuantizedVectorInt8,
  b: QuantizedVectorInt8,
): number {
  const len = Math.min(a.dim, b.dim);
  if (len === 0 || a.scale === 0 || b.scale === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const av = a.values[i];
    const bv = b.values[i];
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Okapi BM25 lexical scorer.
 * k1 = 1.5, b = 0.75, IDF = ln(1 + (N - df + 0.5) / (df + 0.5)).
 */
export function computeBm25Scores(
  documents: readonly Bm25DocumentInput[],
  queryTokens: readonly string[],
  options: Bm25Options = {},
): Bm25ScoreResult[] {
  const n = documents.length;
  if (n === 0) return [];

  const uniqueQueryTerms = Array.from(new Set(queryTokens));
  if (uniqueQueryTerms.length === 0) {
    return documents.map((doc) => ({ docId: doc.docId, score: 0 }));
  }

  const k1 = options.k1 ?? DEFAULT_BM25_K1;
  const b = options.b ?? DEFAULT_BM25_B;

  let totalLength = 0;
  const termFreqs: Map<string, number>[] = Array.from(
    { length: n },
    () => new Map<string, number>(),
  );
  const docFreq = new Map<string, number>();

  for (const term of uniqueQueryTerms) {
    docFreq.set(term, 0);
  }

  for (let i = 0; i < n; i++) {
    const tokens = documents[i].tokens;
    totalLength += tokens.length;
    const tf = termFreqs[i];
    for (const token of tokens) {
      if (docFreq.has(token)) {
        tf.set(token, (tf.get(token) ?? 0) + 1);
      }
    }
    for (const term of tf.keys()) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }

  const avgdl = totalLength / n;
  const idfMap = new Map<string, number>();
  for (const term of uniqueQueryTerms) {
    const df = docFreq.get(term) ?? 0;
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    idfMap.set(term, idf);
  }

  const results: Bm25ScoreResult[] = [];
  for (let i = 0; i < n; i++) {
    const dl = documents[i].tokens.length;
    const tfMap = termFreqs[i];
    const lengthNorm = avgdl > 0 ? 1 - b + b * (dl / avgdl) : 1;
    let score = 0;
    for (const term of uniqueQueryTerms) {
      const tf = tfMap.get(term) ?? 0;
      if (tf === 0) continue;
      const idf = idfMap.get(term) ?? 0;
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * lengthNorm));
    }
    results.push({ docId: documents[i].docId, score });
  }

  results.sort((a, bItem) => {
    if (bItem.score !== a.score) return bItem.score - a.score;
    return a.docId.localeCompare(bItem.docId);
  });

  return results;
}

function buildSnippet(content: string, maxLen = 160): string {
  const clean = content.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

/**
 * Computes hybrid Reciprocal Rank Fusion (RRF) ranking combining Okapi BM25
 * lexical relevance and 8-bit quantized cosine similarity ANN scoring.
 * rrfScore = 1 / (rrfK + bm25Rank) + 1 / (rrfK + annRank).
 */
export function computeHybridRrfRanking(
  params: HybridRrfRankingParams,
): HybridSearchHit[] {
  const docs = params.documents;
  if (docs.length === 0) return [];

  const topK = params.topK ?? DEFAULT_TOP_K;
  const rrfK = params.rrfK ?? DEFAULT_RRF_K;
  const queryTokens = tokenizeText(params.query);

  const bm25Inputs: Bm25DocumentInput[] = docs.map((doc) => ({
    docId: doc.docId,
    tokens:
      doc.tokens && doc.tokens.length > 0
        ? doc.tokens
        : tokenizeText(`${doc.title} ${doc.content}`),
  }));

  const bm25Ranked = computeBm25Scores(
    bm25Inputs,
    queryTokens,
    params.bm25Options,
  );
  const bm25ScoreById = new Map<string, number>();
  const bm25RankById = new Map<string, number>();
  for (let i = 0; i < bm25Ranked.length; i++) {
    bm25ScoreById.set(bm25Ranked[i].docId, bm25Ranked[i].score);
    bm25RankById.set(bm25Ranked[i].docId, i + 1);
  }

  const rawQueryVec =
    params.queryEmbedding && params.queryEmbedding.length > 0
      ? params.queryEmbedding
      : computeDeterministicEmbedding(params.query);
  const quantizedQuery = quantizeVectorInt8(rawQueryVec);

  const annScores = docs.map((doc) => {
    const rawDocVec =
      doc.embedding && doc.embedding.length > 0
        ? doc.embedding
        : computeDeterministicEmbedding(
            `${doc.title} ${doc.content}`,
            rawQueryVec.length,
          );
    const quantizedDoc = quantizeVectorInt8(rawDocVec);
    return {
      docId: doc.docId,
      score: cosineSimilarityInt8(quantizedQuery, quantizedDoc),
    };
  });

  annScores.sort((a, bItem) => {
    if (bItem.score !== a.score) return bItem.score - a.score;
    return a.docId.localeCompare(bItem.docId);
  });

  const annScoreById = new Map<string, number>();
  const annRankById = new Map<string, number>();
  for (let i = 0; i < annScores.length; i++) {
    annScoreById.set(annScores[i].docId, annScores[i].score);
    annRankById.set(annScores[i].docId, i + 1);
  }

  const hits = docs.map((doc) => {
    const bm25Score = bm25ScoreById.get(doc.docId) ?? 0;
    const bm25Rank = bm25RankById.get(doc.docId) ?? docs.length;
    const annScore = annScoreById.get(doc.docId) ?? 0;
    const annRank = annRankById.get(doc.docId) ?? docs.length;
    const rrfScore = 1 / (rrfK + bm25Rank) + 1 / (rrfK + annRank);
    const score = Number(rrfScore.toFixed(8));
    return {
      docId: doc.docId,
      title: doc.title,
      content: doc.content,
      score,
      rrfScore: score,
      bm25Score: Number(bm25Score.toFixed(6)),
      bm25Rank,
      annScore: Number(annScore.toFixed(6)),
      annRank,
      metadata: doc.metadata ?? {},
    };
  });

  hits.sort((a, bItem) => {
    if (bItem.rrfScore !== a.rrfScore) return bItem.rrfScore - a.rrfScore;
    if (bItem.bm25Score !== a.bm25Score) return bItem.bm25Score - a.bm25Score;
    if (bItem.annScore !== a.annScore) return bItem.annScore - a.annScore;
    return a.docId.localeCompare(bItem.docId);
  });

  return hits
    .slice(0, topK)
    .map(({ content, ...hit }) => ({ ...hit, snippet: buildSnippet(content) }));
}
