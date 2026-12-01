"""Mail operons: bounded, portable ADK execution seams for live Mail surfaces."""

from hushh_mcp.operons.mail.receipt_runner import (
    BatchBranchResult,
    InvocationBudgetPlugin,
    batch_extractor_enabled,
    build_batch_prompt,
    clear_receipt_runner_pool,
    receipt_batch_size,
    receipt_context_cache_config,
    run_receipt_batches,
    scope_model_input,
    split_candidate_batches,
    validate_and_unscope_batch,
)

__all__ = [
    "BatchBranchResult",
    "InvocationBudgetPlugin",
    "batch_extractor_enabled",
    "build_batch_prompt",
    "clear_receipt_runner_pool",
    "receipt_batch_size",
    "receipt_context_cache_config",
    "run_receipt_batches",
    "scope_model_input",
    "split_candidate_batches",
    "validate_and_unscope_batch",
]
