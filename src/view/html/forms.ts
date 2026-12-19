// What the page's forms and buttons are made of.
import { html, type Html } from "./html.ts";

export function commandFields(commands: object[]): Html {
  return html`${commands.map((c) => html`<input type="hidden" name="command" value="${JSON.stringify(c)}">`)}`;
}

export const PHAB_ICON = html`<svg><use href="#phab"/></svg>`;
