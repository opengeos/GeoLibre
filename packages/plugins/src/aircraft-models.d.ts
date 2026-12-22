// Vite resolves `?url` imports to the served/hashed asset URL. Declared here
// because this package is also type-checked without Vite's client types.
declare module "*.glb?url" {
  const url: string;
  export default url;
}
