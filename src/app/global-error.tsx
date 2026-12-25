"use client";

export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  const digest = error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : null;

  return (
    <html lang="en">
      <head>
        <title>Temporary error · iAcquireOS</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          display: "grid",
          placeItems: "center",
          padding: "24px",
          fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
          background: "#f5f6fa",
          color: "#0a0d14",
        }}
      >
        <main
          style={{
            width: "100%",
            maxWidth: "420px",
            borderRadius: "24px",
            border: "1px solid rgba(16, 24, 40, 0.1)",
            background: "#ffffff",
            padding: "32px",
            textAlign: "center",
            boxShadow: "0 12px 32px -12px rgba(16, 24, 40, 0.12)",
          }}
        >
          <h1 style={{ margin: 0, fontSize: "22px", fontWeight: 600, letterSpacing: "-0.03em" }}>
            iAcquireOS couldn&apos;t load right now
          </h1>
          <p style={{ margin: "10px 0 0", fontSize: "14px", lineHeight: 1.6, color: "#646d80" }}>
            Try loading the page again. If you just submitted something, check its status before submitting again.
          </p>
          {digest && (
            <p style={{ margin: "12px 0 0", fontFamily: "ui-monospace, monospace", fontSize: "12px", color: "#667085" }}>
              Reference: {digest}
            </p>
          )}
          <button
            type="button"
            onClick={() => retry()}
            style={{
              marginTop: "24px",
              height: "42px",
              padding: "0 20px",
              border: 0,
              borderRadius: "12px",
              background: "linear-gradient(135deg, #2c5bff 0%, #5b4dff 55%, #7945e8 100%)",
              color: "#ffffff",
              fontSize: "14px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
