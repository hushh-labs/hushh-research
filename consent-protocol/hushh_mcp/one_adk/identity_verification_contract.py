"""Owner-facing identity guidance shared by the Hub and Pod without provider imports."""

from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class _Failure:
    category: str
    summary: str
    action: str
    retry: Literal["resume", "fresh", "blocked"]


# Only these codes cross the provider boundary. Never persist or echo a reason,
# document number, report, or an unrecognized provider string.
_DOC_PHOTO = _Failure(
    "document",
    "The ID photo was unclear.",
    "Retake the photo in even light, without glare, with all four corners in focus.",
    "resume",
)
_SELFIE_PHOTO = _Failure(
    "selfie",
    "The selfie was unclear.",
    "Take a new selfie in even light with your face in focus.",
    "resume",
)
_FAILURES = {
    "abandoned": _Failure(
        "session",
        "The check was left unfinished.",
        "Start a new check when ready.",
        "fresh",
    ),
    "consent_declined": _Failure(
        "consent",
        "Consent was declined.",
        "No further action is required.",
        "blocked",
    ),
    "under_supported_age": _Failure(
        "eligibility",
        "The age requirement was not met.",
        "Contact support if you think this is incorrect.",
        "blocked",
    ),
    "country_not_supported": _Failure(
        "eligibility",
        "This check requires a U.S. ID and Social Security number.",
        "Start a new check only if you have both.",
        "fresh",
    ),
    "device_not_supported": _Failure(
        "device",
        "This device cannot complete the check.",
        "Continue on a supported device with a camera.",
        "resume",
    ),
    "email_unverified_other": _Failure(
        "contact",
        "The email address could not be verified.",
        "Review the email verification step on Stripe's secure page.",
        "resume",
    ),
    "phone_unverified_other": _Failure(
        "contact",
        "The phone number could not be verified.",
        "Review the phone verification step on Stripe's secure page.",
        "resume",
    ),
    "email_verification_declined": _Failure(
        "consent",
        "Email verification was declined.",
        "No further action is required.",
        "blocked",
    ),
    "phone_verification_declined": _Failure(
        "consent",
        "Phone verification was declined.",
        "No further action is required.",
        "blocked",
    ),
    "document_expired": _Failure(
        "document",
        "The ID has expired.",
        "Use a current, unexpired U.S. photo ID.",
        "resume",
    ),
    "document_type_not_supported": _Failure(
        "document",
        "This type of ID is unsupported.",
        "Start a new check with a U.S. driver's license, state ID, or passport.",
        "fresh",
    ),
    "document_unverified_other": _Failure(
        "document",
        "The ID could not be verified.",
        "Try again with clear photos of a current U.S. ID.",
        "resume",
    ),
    "document_blurry": _DOC_PHOTO,
    "document_glare": _DOC_PHOTO,
    "document_image_blurry": _DOC_PHOTO,
    "document_image_glare": _DOC_PHOTO,
    "id_number_insufficient_document_data": _Failure(
        "id_number",
        "The ID did not provide enough information.",
        "Try another eligible U.S. photo ID.",
        "resume",
    ),
    "id_number_mismatch": _Failure(
        "id_number",
        "The identity details did not match.",
        "Review your details only on Stripe's secure page.",
        "resume",
    ),
    "id_number_unverified_other": _Failure(
        "id_number",
        "The identification number could not be verified.",
        "Check your details on Stripe's secure page.",
        "resume",
    ),
    "selfie_face_mismatch": _Failure(
        "selfie",
        "The selfie did not match the ID photo.",
        "Retake the selfie with your full face visible.",
        "resume",
    ),
    "selfie_document_missing_photo": _Failure(
        "document",
        "The ID needs a visible portrait.",
        "Try again with a photo ID that clearly shows your face.",
        "resume",
    ),
    "selfie_manipulated": _Failure(
        "selfie",
        "The selfie could not be authenticated.",
        "Contact support to review the check.",
        "blocked",
    ),
    "selfie_unverified_other": _SELFIE_PHOTO,
    "selfie_blurry": _SELFIE_PHOTO,
    "selfie_glare": _SELFIE_PHOTO,
    "verification_failed": _Failure(
        "unknown",
        "The identity check could not be completed.",
        "Contact support before trying again.",
        "blocked",
    ),
}


def safe_failure_code(value: object) -> str:
    return value if isinstance(value, str) and value in _FAILURES else "verification_failed"


def failure_details(status: str, error_code: object) -> dict[str, str | bool | None]:
    """Project only allowlisted recovery guidance. Resume eligibility is rechecked on POST."""
    code = (
        safe_failure_code(error_code)
        if status == "requires_input" and error_code is not None
        else None
    )
    failure = _FAILURES[code] if code else None
    return {
        "failure_code": code,
        "failure_category": failure.category if failure else None,
        "user_summary": failure.summary if failure else None,
        "recovery_action": failure.action if failure else None,
        "retryable": failure.retry != "blocked" if failure else status == "canceled",
        "can_resume_existing_session": status == "requires_input"
        and (failure is None or failure.retry == "resume"),
    }
