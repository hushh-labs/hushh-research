"""Compatibility re-export shim for canonical ``api.routes.finance``."""

from api.routes.finance import finance_router, kai_router

__all__ = ["finance_router", "kai_router"]
