import { describe, expect, test } from "bun:test";
import { norm, pickTables, stems } from "../src/ai/schemaCache";

const lines: Record<string, string> = {
  tbStok: "tbStok(nStokID int, sKodu nvarchar, sAciklama nvarchar)",
  tbRecete: "tbRecete(nReceteID int, nStokID int, sAciklama nvarchar)",
  TBLURERECETEPOZ: "TBLURERECETEPOZ(IND int, RECETENO nvarchar, MIKTAR float)",
  tbCari: "tbCari(nCariID int, sUnvan nvarchar)",
  tbFatura: "tbFatura(nFaturaID int, nCariID int, lTutar money)",
};

describe("şemadan tablo seçimi", () => {
  test("Türkçe karakterler sadeleşir", () => {
    expect(norm("Reçete Şişe ığdır")).toBe("recetesiseigdir");
    expect(stems("uslu fındık reçetesi nedir")).toEqual(["uslu", "find", "rece"]);
  });
  test("soruyla ilgili tablolar seçilir", () => {
    const picked = pickTables(lines, "uslu fındık reçetesi");
    expect(picked[0]).toContain("tbRecete");
    expect(picked.join()).toContain("TBLURERECETEPOZ");
    expect(picked.join()).not.toContain("tbFatura");
  });
  test("cari ve fatura sorusu", () => {
    const picked = pickTables(lines, "Ahmet carisinin faturaları");
    expect(picked.slice(0, 2).join()).toContain("tbCari");
    expect(picked.join()).toContain("tbFatura");
  });
  test("eşleşme yoksa boş", () => {
    expect(pickTables(lines, "merhaba")).toEqual([]);
  });
});
