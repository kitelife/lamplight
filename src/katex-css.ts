/** The KaTeX stylesheet as text, in a chunk of its own. A sanitized page
 *  lives in another document and needs the sheet inlined; loading it only
 *  when math is actually rendered keeps it out of the startup bundle. */
import css from "katex/dist/katex.min.css?inline";

export default css;
