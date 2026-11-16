import { test } from "node:test";
import assert from "node:assert/strict";
import { randomMonth } from "../server/fake-data.js";

// The ES enrollment flow taps the month spinner by its Spanish label, so the
// month variable must follow the flow's language.
test("randomMonth follows lang", () => {
  const EN = ["January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"];
  const ES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
    "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
  for (let i = 0; i < 50; i++) {
    assert.ok(EN.includes(randomMonth()), "default is English");
    assert.ok(ES.includes(randomMonth({ lang: "es" })), "lang:es is Spanish");
  }
});
