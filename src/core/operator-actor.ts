export type OperatorRole = 'owner' | 'support' | 'billing';

/** Who is calling on the operator host: set by the operator session hook, never by a tenant one. */
export type OperatorActor = {
  operatorId: string;
  role: OperatorRole;
};
