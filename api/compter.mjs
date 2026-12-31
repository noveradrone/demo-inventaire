// src/lib/compterServeur.ts
var ADRESSE = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
var MODELE = "gemini-3.1-flash-lite";
var TAILLE_MAX = 4e6;
var PAR_MINUTE = 8;
var consigne = (nom) => `Shop inventory. The product to count is named "${nom}" (the name can be in any language, short or incomplete). Detect every unit of this product. If nothing in the photo can be this product, return no units. Go shelf by shelf from top to bottom, level by level, left to right, up to the far end of each shelf where units look smaller. Include a unit partly hidden by a neighbour or by a shelf edge when at least a third of it is visible. Ignore units of which only the lid or a thin strip shows behind another one, and ignore other products. One entry per physical unit. Return box_2d as [ymin,xmin,ymax,xmax] normalized to 0-1000. In product, write in French, in a few words, what you counted.`;
var FORMAT = {
  type: "json_schema",
  json_schema: {
    name: "comptage",
    schema: {
      type: "object",
      properties: {
        product: { type: "string" },
        units: {
          type: "array",
          items: { type: "object", properties: { box_2d: { type: "array", items: { type: "integer" } } }, required: ["box_2d"] }
        }
      },
      required: ["product", "units"]
    }
  }
};
var surface = ([h, g, b, d]) => (b - h) * (d - g);
function recouvrement(a, b) {
  const commun = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return commun / (surface(a) + surface(b) - commun);
}
function lireReponse(texte) {
  const { units } = JSON.parse(texte);
  const boites = [];
  for (const { box_2d: b } of units) {
    if (!Array.isArray(b) || b.length !== 4 || !b.every((n) => Number.isFinite(n) && n >= 0 && n <= 1e3)) continue;
    const boite = b;
    if (boite[2] <= boite[0] || boite[3] <= boite[1]) continue;
    if (boites.every((autre) => recouvrement(boite, autre) < 0.6)) boites.push(boite);
  }
  return { boites };
}
var nomSur = (nom) => String(nom ?? "").replace(/[\p{C}"“”`\\]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 120);
var demandes = /* @__PURE__ */ new Map();
function tropDeDemandes(qui) {
  const maintenant = Date.now();
  for (const [cle, dates] of demandes) if (maintenant - dates.at(-1) > 6e4) demandes.delete(cle);
  const recentes = (demandes.get(qui) ?? []).filter((d) => maintenant - d < 6e4);
  if (recentes.length >= PAR_MINUTE) return true;
  demandes.set(qui, [...recentes, maintenant]);
  return false;
}
var erreur = (statut, message) => Response.json({ message }, { status: statut });
function GET() {
  return Response.json({ pret: Boolean(process.env.GEMINI_API_KEY) }, { headers: { "Cache-Control": "no-store" } });
}
async function POST(demande) {
  const cle = process.env.GEMINI_API_KEY;
  if (!cle) return erreur(503, "Le comptage par photo n’est pas encore activé.");
  const origine = demande.headers.get("origin");
  if (!origine || !URL.canParse(origine) || new URL(origine).host !== demande.headers.get("host")) return erreur(403, "Demande refusée.");
  if (tropDeDemandes(demande.headers.get("x-forwarded-for")?.split(",")[0] ?? "")) {
    return erreur(429, "Trop de photos d’affilée. Attendez une minute.");
  }
  if (Number(demande.headers.get("content-length")) > TAILLE_MAX) return erreur(413, "Photo trop lourde.");
  const corps = await demande.json().catch(() => null);
  const image = corps?.image;
  const nom = nomSur(corps?.nom);
  if (typeof image !== "string" || image.length > TAILLE_MAX || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(image) || !nom) {
    return erreur(400, "Photo illisible.");
  }
  for (let essai = 0; essai < 2; essai++) {
    try {
      const reponse = await fetch(ADRESSE, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cle}` },
        signal: AbortSignal.timeout(25e3),
        body: JSON.stringify({
          model: MODELE,
          temperature: 0,
          response_format: FORMAT,
          messages: [
            { role: "user", content: [{ type: "image_url", image_url: { url: image } }, { type: "text", text: consigne(nom) }] }
          ]
        })
      });
      if (reponse.status === 429) return erreur(429, "La limite gratuite de l’IA est atteinte. Attendez une minute, ou tapez la quantité.");
      if (reponse.status < 500 && !reponse.ok) {
        console.error("IA : refus", reponse.status);
        return erreur(502, "L’IA a refusé la demande. La clé est à vérifier.");
      }
      const { choices } = await reponse.json();
      if (choices[0].finish_reason === "stop") return Response.json(lireReponse(choices[0].message.content));
    } catch {
    }
  }
  return erreur(502, "L’IA n’a pas répondu. Réessayez, ou tapez la quantité.");
}
export {
  GET,
  POST,
  lireReponse,
  nomSur
};
