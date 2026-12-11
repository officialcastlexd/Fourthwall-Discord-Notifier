const encoder = new TextEncoder();

const FOURTHWALL_API =
  "https://api.fourthwall.com/open-api/v1.0/";

const SHOP_API = FOURTHWALL_API + "shops/current";
const PRODUCT_API = FOURTHWALL_API + "products/";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Health check
    if (request.method === "GET" && url.pathname === "/") {
      return Response.json({
        status: "online",
        service: "Fourthwall Discord Notifier"
      });
    }

    // Webhook endpoint
    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }

    if (
      !env.DISCORD_WEBHOOK_URL ||
      !env.FOURTHWALL_WEBHOOK_SECRET ||
      !env.FOURTHWALL_API_USERNAME ||
      !env.FOURTHWALL_API_PASSWORD
    ) {
      return new Response("Server configuration error", {
        status: 500
      });
    }

    try {
      const rawBody = await request.text();

      if (rawBody.length > 1000000) {
        return new Response("Payload too large", { status: 413 });
      }

      // Verify Fourthwall signature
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

      // Authenticate with Fourthwall API
      const credentials = btoa(
        `${env.FOURTHWALL_API_USERNAME}:${env.FOURTHWALL_API_PASSWORD}`
      );

      const apiHeaders = {
        Authorization: `Basic ${credentials}`,
        Accept: "application/json"
      };

      // Retrieve shop information
      const shopResponse = await fetch(SHOP_API, {
        headers: apiHeaders,
        signal: AbortSignal.timeout(6000)
      });

      if (!shopResponse.ok) {
        return new Response("Unable to retrieve shop information", {
          status: 502
        });
      }

      const shopDetails = await shopResponse.json();

      const shopName = cleanText(
        shopDetails.name ||
        shopDetails.shop?.name ||
        shopDetails.displayName ||
        "Fourthwall Shop",
        150
      );

      // Verify the shop ID when both IDs are available
      const webhookShopId = order.shopId || event.shopId;
      const apiShopId =
        shopDetails.id ||
        shopDetails.shop?.id;

      if (
        webhookShopId &&
        apiShopId &&
        String(webhookShopId) !== String(apiShopId)
      ) {
        return new Response("Shop ID mismatch", { status: 403 });
      }

      // Only extract approved supporter information
      const username = cleanText(
        order.username || "Anonymous supporter",
        100
      );

      const supporterMessage = cleanText(
        order.message || "",
        1000
      );

      const offers = Array.isArray(order.offers)
        ? order.offers
        : [];

      // Retrieve product images from Fourthwall
      const products = await Promise.all(
        offers.map(async (item) => {
          const variant = item.variant || {};

          const product = {
            name: cleanText(item.name || "Merchandise", 256),
            variant: cleanText(
              variant.attributes?.description ||
              variant.name ||
              "",
              200
            ),
            quantity: Math.max(
              1,
              Number(variant.quantity) || 1
            ),
            image: null
          };

          if (!item.id) {
            return product;
          }

          try {
            const response = await fetch(
              PRODUCT_API + encodeURIComponent(item.id),
              {
                headers: apiHeaders,
                signal: AbortSignal.timeout(6000)
              }
            );

            if (!response.ok) {
              return product;
            }

            const details = await response.json();

            // Match the exact purchased variant
            const matchingVariant = (
              details.variants || []
            ).find(v => v.id === variant.id);

            const image =
              matchingVariant?.images?.[0]?.transformedUrl ||
              matchingVariant?.images?.[0]?.url ||
              details.images?.[0]?.transformedUrl ||
              details.images?.[0]?.url ||
              details.thumbnailImage?.transformedUrl ||
              details.thumbnailImage?.url;

            if (
              typeof image === "string" &&
              image.startsWith("https://")
            ) {
              product.image = image;
            }

            if (details.name) {
              product.name = cleanText(details.name, 256);
            }

          } catch {
            // Product lookup failure won't prevent notification
          }

          return product;
        })
      );

      // Return only approved information for now.
      // Browser Rendering and Discord image delivery come later.
      return Response.json({
        success: true,
        shopName,
        username,
        message: supporterMessage,
        products
      });

    } catch {
      return new Response("Webhook processing failed", {
        status: 500
      });
    }
  }
};

// Remove control characters and limit displayed text
function cleanText(value, limit) {
  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, limit);
}

// Constant-time signature comparison
function safeCompare(a, b) {
  if (a.length !== b.length) return false;

  let result = 0;

  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}
