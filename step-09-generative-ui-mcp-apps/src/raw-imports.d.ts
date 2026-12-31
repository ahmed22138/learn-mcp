// Vite turns `import x from "./file.html?raw"` into the file's text as a
// string. This tells TypeScript so. Used by src/widgets.ts for the built widgets.
declare module "*.html?raw" {
	const text: string;
	export default text;
}
