/** Explicit response DTOs (contracts §5). Internal records are never spread into responses. */

export interface HealthDTO {
  status: 'ok';
  version: string;
}
