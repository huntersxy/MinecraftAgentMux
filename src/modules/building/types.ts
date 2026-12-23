/** Shared plain-data contracts for the building planning layer. */

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type BlockProperties = Readonly<Record<string, string>>;

export interface BlueprintBlock extends Vec3 {
  readonly name: string;
  readonly properties?: BlockProperties | undefined;
  readonly index?: number | undefined;
  readonly role?: string | undefined;
}
