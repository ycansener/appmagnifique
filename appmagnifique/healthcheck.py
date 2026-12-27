import os
import ssl
import urllib.request


def main():
    cert = os.environ.get("APPMAGNIFIQUE_TLS_CERT", "")
    context = None
    if cert:
        context = ssl.create_default_context(cafile=cert)
        # Trust the configured certificate; the loopback address may not be in its SAN.
        context.check_hostname = False
    scheme = "https" if cert else "http"
    port = int(os.environ.get("APPMAGNIFIQUE_PORT", "8080"))
    with urllib.request.urlopen(f"{scheme}://127.0.0.1:{port}/health", context=context, timeout=3):
        pass


if __name__ == "__main__":
    main()
