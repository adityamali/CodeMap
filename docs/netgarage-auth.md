# Account authentication

For self-hosted deployments, register a confidential web client with your identity provider. Configure your own HTTPS origin and register its exact `/auth/callback` URL. Keep separate registrations for development and production.

Set `CODEMAP_PUBLIC_ORIGIN`, `CODEMAP_REQUIRE_AUTH=1`, `NETGARAGE_AUTH_CLIENT_ID` and `NETGARAGE_AUTH_CLIENT_SECRET` on the server. Set `CODEMAP_OIDC_ISSUER` for a custom provider. Keep credentials in your deployment's secret store.

Account sign-in and GitHub repository authorization are separate steps. See the [cloud guide](cloud.md) for GitHub App configuration.

When upgrading an identity provider, verify that the registered callback and approved identity scopes still match your deployment. Test sign-in and sign-out before enabling access.

Signed-out visitors can explore the sample repository. CodeMap preserves workspace links through sign-in and offers a retry if the provider exchange fails.
