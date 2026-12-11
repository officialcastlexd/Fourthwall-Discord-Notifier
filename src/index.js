const encoder = new TextEncoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Basic health check
    if (request.method === "GET" && url.pathname === "/") {
      return Response.json({
        status: "online",
        service: "Fourthwall Discord Notifier"
      });
    }

    // Only accept Fourthwall webhook POST requests
    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }

    if (!env.DISCORD_WEBHOOK_URL || !env.FOURTHWALL_WEBHOOK_SECRET) {
      return new Response("Server configuration error", {
        status: 500
      });
    }

    try {
      const rawBody = await request.text();

      if (rawBody.length > 1000000) {
        return new Response("Payload too large", { status: 413 });
      }

      // Verify Fourthwall's HMAC signature
      const receivedSignature = request.headers.get(
        "X-Fourthwall-Hmac-SHA256"
      );

      if (!receivedSignature) {
        return new Response("Missing signature", { status: 401 });
      }

      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(env.FOURTHWALL_WEBHOOK_SECRET),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );

      const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        encoder.encode(rawBody)
      );

      const expectedSignature = btoa(
        String.fromCharCode(...new Uint8Array(signature))
      );

      if (!safeCompare(receivedSignature, expectedSignature)) {
        return new Response("Invalid signature", { status: 401 });
      }

      const event = JSON.parse(rawBody);

      if (event.type !== "ORDER_PLACED" || !event.data) {
        return new Response("Unsupported event", { status: 400 });
      }

      const order = event.data;
      const total = order.amounts?.total;

      const currency = total?.currency || "USD";
      const amount = Number(total?.value);

      const formattedTotal = Number.isFinite(amount)
        ? new Intl.NumberFormat("en-CA", {
            style: "currency",
            currency
          }).format(amount)
        : "Unavailable";

      // Build product descriptions
      const products = (order.offers || [])
        .slice(0, 10)
        .map(item => {
          const variant = item.variant || {};
          const quantity = variant.quantity ?? 1;

          return `**${item.name || "Unknown product"}**\n` +
            `Variant: ${variant.name || "Standard"}\n` +
            `Quantity: ${quantity}`;
        });

      const productDescription = products.length
        ? products.join("\n\n")
        : "Product information unavailable";

      const embed = {
        title: "New Store Purchase!",
        description: "Someone just supported CastleXD!",
        color: 0x9146FF,
        fields: [
          {
            name: "Customer",
            value: String(order.username || "Anonymous").slice(0, 256),
            inline: true
          },
          {
            name: "Order Total",
            value: formattedTotal,
            inline: true
          },
          {
            name: "Order Number",
            value: String(order.friendlyId || "Unavailable"),
            inline: true
          },
          {
            name: "Purchased Items",
            value: productDescription.slice(0, 1024),
            inline: false
          }
        ],
        footer: {
          text: "CastleXD • Fourthwall Store"
        },
        timestamp: event.createdAt || new Date().toISOString()
      };

      if (event.testMode) {
        embed.title = "[TEST] New Store Purchase!";
      }

      // Send notification to Discord
      const discordResponse = await fetch(env.DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          embeds: [embed],
          allowed_mentions: {
            parse: []
          }
        }),
        signal: AbortSignal.timeout(1500)
      });

      if (!discordResponse.ok) {
        return new Response("Discord delivery failed", {
          status: 502
        });
      }

      return Response.json({ success: true });

    } catch (error) {
      return new Response("Webhook processing failed", {
        status: 500
      });
    }
  }
};

// Constant-time signature comparison
function safeCompare(a, b) {
  if (a.length !== b.length) return false;

  let result = 0;

  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}
