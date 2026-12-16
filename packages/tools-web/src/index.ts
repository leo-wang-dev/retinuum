export * from "./fetch.ts";
export * from "./search.ts";

import { webFetchTool } from "./fetch.ts";
import { webSearchTool } from "./search.ts";
/** 网页工具：web_search + web_fetch。 */
export const webTools = () => [webSearchTool(), webFetchTool()];
