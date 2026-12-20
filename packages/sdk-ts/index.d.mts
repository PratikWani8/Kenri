/** A JSON object whose keys are defined by the rulepack or the caller. */
export type JsonObject = Record<string, unknown>;

/** Input identifiers mapped to eligibility values. */
export type Inputs = Record<string, unknown>;

export interface ApiErrorDetail {
  field?: string;
  code?: string;
  message?: string;
}

export declare class KenriApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: ApiErrorDetail[];
  constructor(status: number, code: string, message: string, details?: ApiErrorDetail[]);
}

export interface SchemeListParams {
  jurisdiction?: string;
  category?: string;
  q?: string;
  page?: number;
  per_page?: number;
}

export interface PaginationMeta {
  total: number;
  page: number;
  per_page: number;
  total_pages: number;
}

export interface SchemeListResponse {
  data: JsonObject[];
  meta: PaginationMeta;
}

export type DecisionOutcome = 'eligible' | 'ineligible' | 'needs_info' | 'not_in_force';

export interface Decision {
  scheme_id: string;
  version: string;
  status: string;
  as_of: string;
  outcome: DecisionOutcome;
  missing_inputs: string[] | null;
  criteria: JsonObject[] | null;
  verify: JsonObject[] | null;
  hints?: JsonObject[];
  assurance: string;
  rulepack_digest: string;
  decision_digest: string;
}

export interface EvaluateResponse {
  data: Decision;
}

export interface ScreenResponse {
  data: Decision[];
}

/** The documented `POST /v1/packets` body. */
export interface PacketRequest {
  scheme_id: string;
  version: string;
  inputs?: Inputs;
  as_of: string;
  consent: boolean;
}

export interface KenriClientOptions {
  /** Per-request timeout in milliseconds; 0 or null disables it. Default 10000. */
  timeoutMs?: number | null;
}

export declare class KenriClient {
  constructor(baseUrl: string, fetchImpl?: typeof fetch, options?: KenriClientOptions);
  baseUrl: string;
  fetch: typeof fetch;
  timeoutMs: number | null;
  listSchemes(params?: SchemeListParams): Promise<SchemeListResponse>;
  /** The API documents no response schema for this route; the body is passed through. */
  getSchemeVersions(id: string): Promise<JsonObject>;
  evaluate(rulepack: JsonObject, inputs: Inputs, asOf: string): Promise<EvaluateResponse>;
  screen(rulepacks: JsonObject[], inputs: Inputs, asOf: string): Promise<ScreenResponse>;
  /** Rejects with `KenriApiError` status 501 until packet generation ships. */
  generatePacket(
    schemeId: string,
    version: string,
    inputs: Inputs,
    asOf: string,
    consent: boolean,
  ): Promise<JsonObject>;
}

export type WasmEvaluator = (rulepackJson: string, inputsJson: string, asOf: string) => string;

export interface KenriLocalClientOptions {
  /** Optional custom async loader returning the WASM evaluator function. */
  loadEngine?: () => Promise<WasmEvaluator>;
  /** Optional pre-initialized WASM evaluator function. */
  evaluator?: WasmEvaluator;
}

export declare class KenriLocalClient {
  constructor(options?: KenriLocalClientOptions);
  evaluate(rulepack: JsonObject, inputs: Inputs, asOf: string): Promise<EvaluateResponse>;
  screen(rulepacks: JsonObject[], inputs: Inputs, asOf: string): Promise<ScreenResponse>;
}
