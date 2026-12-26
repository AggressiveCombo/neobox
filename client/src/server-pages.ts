// The arrow keys on the server's own pages (/status, /admin and the 404 page), as in the game. Built as /page-keys.js.

import { pageKeys } from "./ui/page-keys";

document.addEventListener("keydown", (e) => pageKeys(e, Array.from(document.querySelectorAll<HTMLElement>("dialog[open]")).at(-1) ?? document.body));
