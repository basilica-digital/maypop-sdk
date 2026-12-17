declare module "*.svg" {
  const drawing: {
    readonly viewBox: string;
    readonly circles: ReadonlyArray<Readonly<Record<string, string>>>;
  };
  export default drawing;
}
