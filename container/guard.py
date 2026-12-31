"""Fail closed before starting genuine Vibe ACP; never fall back to an API key.

Also writes the models this subscription offers, with Vibe's own limits, to $BRIDGE_MODELS_FILE.
"""

import asyncio
import json
import os
from pathlib import Path
import sys


async def check() -> dict:
    from importlib.metadata import version
    from vibe.core.config.default_orchestrator import build_default_orchestrator
    from vibe.core.config.harness_files import init_harness_files_manager
    from vibe.core.config.layers.model_catalog import apply_model_catalog
    from vibe.core.model_catalog.client import fetch_model_catalog
    from vibe.core.platform_auth._mistral import mistral_credentials
    from vibe.setup.auth._auth_mechanism import AuthMechanism, effective_cli_auth_mechanism, read_persisted_auth_mechanism
    from vibe.setup.auth._oidc_runtime import read_stored_oidc_tokens
    from vibe.setup.auth.auth_state import supports_cli_oidc_provider

    if version("mistral-vibe") != os.environ.get("VIBE_APPROVED_VERSION"):
        raise RuntimeError("Vibe version not approved")
    if os.environ.get("VIBE_TOKEN_STORE") != "file":
        raise RuntimeError("Dedicated file store required")
    if Path(os.environ["VIBE_HOME"], ".env").exists():
        raise RuntimeError("API-key dotenv store forbidden")
    if read_persisted_auth_mechanism() is not AuthMechanism.OIDC:
        raise RuntimeError("Explicit subscription sign-in required")
    if effective_cli_auth_mechanism() is not AuthMechanism.OIDC:
        raise RuntimeError("API-key authentication forbidden")
    if read_stored_oidc_tokens() is None:
        raise RuntimeError("Subscription sign-in missing")

    init_harness_files_manager("user", "project")
    orchestrator = await build_default_orchestrator()
    mistral = mistral_credentials(orchestrator.config)
    catalog = mistral and await fetch_model_catalog(mistral.provider.api_base, mistral.credentials)
    if not catalog:
        raise RuntimeError("Model catalog unavailable")
    await apply_model_catalog(orchestrator, catalog)
    config = orchestrator.config
    models = {}
    for model in config.available_models().values():
        provider = config.get_provider_for_model(model)
        if not supports_cli_oidc_provider(provider) or provider.extra_headers or provider.env_http_headers:
            raise RuntimeError("Only first-party OIDC providers allowed")
        if model.requires is None:  # a model locked behind another plan is not offered
            models[model.alias] = {"max_input_tokens": model.max_context_length, "max_output_tokens": model.max_output_tokens}
    return models


try:
    models = asyncio.run(check())
    if path := os.environ.get("BRIDGE_MODELS_FILE"):
        Path(path).write_text(json.dumps(models))
except Exception:
    # Do not print exceptions, config values, account identity or token contents.
    print("Subscription-only Vibe unavailable; API-key fallback is disabled.", file=sys.stderr)
    sys.exit(1)

from vibe.acp.entrypoint import main

main()
