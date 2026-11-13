/**
 * The language components of Prism are side-effect scripts: each one
 * registers its grammar on the Prism instance the core put on window.
 * They carry no types of their own; importing them is all there is.
 */
declare module "prismjs/components/prism-*";
