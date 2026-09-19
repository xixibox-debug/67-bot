export async function onRequest() {
  return new Response(JSON.stringify({ ok: true, service: "67" }), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
