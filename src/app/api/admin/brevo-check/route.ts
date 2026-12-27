import { NextResponse } from "next/server";
import { SITE } from "@/lib/config";
import { getServiceSupabase } from "@/lib/server-clients";

type Check = { label: string; ok: boolean; detail: string };

const API = "https://api.brevo.com/v3";
const reply = (body: Record<string, unknown>, status = 200) =>
  NextResponse.json(body, { status });

async function brevo(path: string, key: string) {
  const res = await fetch(`${API}${path}`, {
    headers: { "api-key": key, accept: "application/json" },
    cache: "no-store",
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json: json as Record<string, unknown> | null, text };
}

// Admin : vérifie la connexion Brevo (clé, liste, expéditeur) et peut envoyer un e-mail test.
export async function POST(req: Request) {
  const supabase = getServiceSupabase();
  const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
  if (!supabase || !token) return reply({ error: "Non autorisé" }, 401);
  const { data: userData } = await supabase.auth.getUser(token);
  const user = userData.user;
  if (!user) return reply({ error: "Non autorisé" }, 401);
  const { data: admin } = await supabase
    .from("admins")
    .select("user_id")
    .eq("user_id", user.id)
    .maybeSingle();
  if (!admin) return reply({ error: "Non autorisé" }, 403);

  const body = (await req.json().catch(() => null)) as { sendTest?: unknown } | null;
  const checks: Check[] = [];
  const key = process.env.BREVO_API_KEY?.trim();
  const listRaw = process.env.BREVO_LIST_ID?.trim();
  const sender = process.env.BREVO_SENDER_EMAIL?.trim() || SITE.email;

  if (!key) {
    checks.push({
      label: "Clé API",
      ok: false,
      detail:
        "Variable BREVO_API_KEY absente dans Vercel (Settings > Environment Variables), ou ajoutée sans redéployer.",
    });
    return reply({ checks });
  }
  if (key.startsWith("xsmtpsib-")) {
    checks.push({
      label: "Clé API",
      ok: false,
      detail:
        "C'est une clé SMTP (xsmtpsib-…), pas une clé API. Dans Brevo : Paramètres > SMTP & API > onglet « Clés API » > Générer une clé (elle commence par xkeysib-).",
    });
    return reply({ checks });
  }

  const account = await brevo("/account", key);
  if (account.status !== 200) {
    const msg = String(account.json?.message ?? account.text).slice(0, 300);
    const ipBlocked = /ip/i.test(msg) && /(unrecogni|authori|unknown)/i.test(msg);
    checks.push({
      label: "Clé API",
      ok: false,
      detail: ipBlocked
        ? "Brevo bloque les appels venant d'une adresse IP inconnue (Vercel change d'IP). Dans Brevo : Paramètres > Sécurité > IP autorisées > désactiver le blocage des IP inconnues."
        : `Brevo refuse la clé (${account.status}) : ${msg}. Recréez une clé API (xkeysib-…) et collez-la dans Vercel, puis redéployez.`,
    });
    return reply({ checks });
  }
  const company = String(account.json?.companyName ?? account.json?.email ?? "");
  checks.push({ label: "Clé API", ok: true, detail: `Connectée au compte Brevo ${company}`.trim() });

  // Liste de la newsletter
  const listId = Number(listRaw);
  if (!listRaw) {
    checks.push({
      label: "Liste newsletter",
      ok: false,
      detail: "Variable BREVO_LIST_ID absente : les inscrites ne sont pas ajoutées à une liste Brevo.",
    });
  } else if (!Number.isInteger(listId) || listId <= 0) {
    checks.push({
      label: "Liste newsletter",
      ok: false,
      detail: `BREVO_LIST_ID doit être un simple numéro (ex. 3), pas « ${listRaw.slice(0, 40)} ».`,
    });
  } else {
    const list = await brevo(`/contacts/lists/${listId}`, key);
    checks.push(
      list.status === 200
        ? {
            label: "Liste newsletter",
            ok: true,
            detail: `Liste n°${listId} « ${String(list.json?.name ?? "")} » (${String(list.json?.uniqueSubscribers ?? list.json?.totalSubscribers ?? 0)} contacts)`,
          }
        : {
            label: "Liste newsletter",
            ok: false,
            detail: `La liste n°${listId} n'existe pas dans ce compte Brevo (Contacts > Listes : regardez la colonne ID).`,
          },
    );
  }

  // Expéditeur
  const senders = await brevo("/senders", key);
  const list = (senders.json?.senders ?? []) as { email?: string; active?: boolean }[];
  const found = list.find((s) => s.email?.toLowerCase() === sender.toLowerCase());
  checks.push(
    found?.active
      ? { label: "Expéditeur", ok: true, detail: `${sender} est validé` }
      : {
          label: "Expéditeur",
          ok: false,
          detail: found
            ? `${sender} n'est pas encore validé : ouvrez l'e-mail de confirmation envoyé par Brevo.`
            : `${sender} n'est pas déclaré dans Brevo (Paramètres > Expéditeurs, domaines… > Ajouter un expéditeur), ou BREVO_SENDER_EMAIL est mal écrit.`,
        },
  );

  // E-mail test vers l'adresse de l'admin connectée
  if (body?.sendTest === true && user.email) {
    const res = await fetch(`${API}/smtp/email`, {
      method: "POST",
      headers: { "api-key": key, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { email: sender, name: SITE.name },
        to: [{ email: user.email }],
        subject: `Test Brevo — ${SITE.name}`,
        htmlContent: `<p>Si vous lisez ceci, les e-mails de ${SITE.name} partent bien via Brevo.</p>`,
      }),
    });
    checks.push(
      res.ok
        ? { label: "E-mail test", ok: true, detail: `Envoyé à ${user.email} (regardez aussi les spams)` }
        : {
            label: "E-mail test",
            ok: false,
            detail: `Refusé par Brevo (${res.status}) : ${(await res.text()).slice(0, 300)}`,
          },
    );
  }

  return reply({ checks });
}
