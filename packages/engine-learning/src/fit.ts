import { choleskySolve, dot, sigmoid } from './linalg';

// The learned part of the ranker is a CORRECTION to the rules, not a
// replacement (ADR-0021). The model is
//
//     logit E[y] = ruleScore + b + w · x
//
// with the rule score entering as a fixed offset (coefficient 1) and a ridge
// penalty on w. With no data, or with a heavy penalty, w is 0 and the order
// is exactly the rules' order. Whatever is learned is learned as a
// departure from rules, and the penalty is the price of departing.

export interface FitRow {
  /** Features, in FEATURE_KEYS order. */
  x: readonly number[];
  /** The rule score: a fixed term, not fitted. */
  offset: number;
  /** Outcome in [0, 1]: months worked out of three. */
  y: number;
  weight?: number;
}

export interface FitOptions {
  /** Ridge penalty on the weights (not on the intercept). Must be > 0. */
  l2: number;
  maxIter?: number;
  tol?: number;
}

export interface FitResult {
  intercept: number;
  weights: number[];
  iterations: number;
  converged: boolean;
}

/**
 * Newton's method on the penalised log-likelihood. Deterministic: no random
 * start, no learning rate. A fractional outcome uses the same equations as a
 * binary one.
 */
export function fitResidualLogit(rows: readonly FitRow[], opts: FitOptions): FitResult {
  if (!(opts.l2 > 0)) throw new Error('l2 must be greater than zero');
  const d = rows[0]?.x.length ?? 0;
  const maxIter = opts.maxIter ?? 50;
  const tol = opts.tol ?? 1e-8;
  const theta = new Array<number>(d + 1).fill(0); // [intercept, ...weights]
  if (rows.length === 0) return { intercept: 0, weights: [], iterations: 0, converged: true };

  let iterations = 0;
  let converged = false;
  while (iterations < maxIter) {
    iterations++;
    const g = new Array<number>(d + 1).fill(0);
    const h: number[][] = Array.from({ length: d + 1 }, () => new Array<number>(d + 1).fill(0));
    const w = theta.slice(1);
    for (const row of rows) {
      const wt = row.weight ?? 1;
      const mu = sigmoid(row.offset + theta[0] + dot(w, row.x));
      const resid = wt * (row.y - mu);
      const curv = wt * Math.max(mu * (1 - mu), 1e-9);
      g[0] += resid;
      h[0][0] += curv;
      for (let j = 0; j < d; j++) {
        const xj = row.x[j];
        g[j + 1] += resid * xj;
        h[0][j + 1] += curv * xj;
        for (let k = 0; k <= j; k++) h[j + 1][k + 1] += curv * xj * row.x[k];
      }
    }
    for (let j = 1; j <= d; j++) {
      g[j] -= opts.l2 * theta[j];
      h[j][j] += opts.l2;
      h[j][0] = h[0][j];
      for (let k = 1; k < j; k++) h[k][j] = h[j][k];
    }
    h[0][0] += 1e-9; // keeps the intercept solvable when every weight is 0
    const step = choleskySolve(h, g);
    // A very large step means a nearly flat likelihood: take part of it.
    const largest = step.reduce((m, s) => Math.max(m, Math.abs(s)), 0);
    const scale = largest > 5 ? 5 / largest : 1;
    for (let j = 0; j <= d; j++) theta[j] += scale * step[j];
    if (largest * scale < tol) {
      converged = true;
      break;
    }
  }
  return { intercept: theta[0], weights: theta.slice(1), iterations, converged };
}
