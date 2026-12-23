# IDEXCY API authentication setup

This branch introduces signed bearer sessions and authenticated Razorpay endpoints. Do not deploy it until the following Cloudflare Worker secrets are configured for the `d1-server` Worker.

Required secrets:

- `AUTH_TOKEN_SECRET`: a cryptographically random secret with at least 32 characters. Generate a unique value; do not reuse a password or commit it.
- `RAZORPAY_KEY_ID`: the Razorpay API key ID for the same live/test mode used by checkout.
- `RAZORPAY_KEY_SECRET`: the matching Razorpay API key secret.

Set them from the server repository using Wrangler:

```sh
npx wrangler secret put AUTH_TOKEN_SECRET
npx wrangler secret put RAZORPAY_KEY_ID
npx wrangler secret put RAZORPAY_KEY_SECRET
```

Keep the existing `d1_server` D1 binding and `RESEND_API_KEY` secret. Never place these values in frontend `.env` files or source code.

The frontend checkout now sends authenticated cart items to `POST /api/razorpay/create-order`; the Worker calculates the amount from D1 product prices. Payment verification checks the Razorpay HMAC signature, captured payment status, amount, and account ownership. Order creation repeats those checks server-side.

All `/api/admin/*` endpoints require a signed-in user whose current D1 `is_admin` value is 1. Customer order endpoints derive the user ID from the verified token rather than trusting a query parameter.

Deployment sequence:
1. Configure the secrets above in the Cloudflare Worker environment.
2. Deploy this server branch to the existing `d1-server` Worker.
3. Deploy the frontend `remove-supabase` branch to the IDEXCY site.
4. Test signup, email verification, login, admin access, Razorpay test payment, and order history before using live payments.
