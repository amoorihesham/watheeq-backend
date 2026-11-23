/** Where a request is in its life (contract `RequestState`); stages live inside `open`. */
export type RequestState = 'waiting_triage' | 'open' | 'closed' | 'rejected';
