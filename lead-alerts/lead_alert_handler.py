"""Turns a small lead-alert request from Prospectus intake into a Caducus notification event."""

from __future__ import annotations

import hashlib
import json
import logging
import os
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Mapping, Optional

from caducus.notify.events import DETAIL_TYPE, SOURCE_PREFIX, EventInvalid, parse_event

LEAD_NOTIFICATION_KIND = "lead.new"
PROSPECTUS_PRODUCT = "prospectus"
EVENT_SOURCE = SOURCE_PREFIX + PROSPECTUS_PRODUCT
SEVERITY_BY_SPAM_VERDICT = {"clean": "warning", "uncertain": "info"}
MAXIMUM_EXCERPT_CHARACTERS = 280
MAXIMUM_TITLE_CHARACTERS = 120

logger = logging.getLogger(__name__)

EventPublisher = Callable[[Mapping[str, Any]], None]


class LeadAlertRequestInvalid(ValueError):
    pass


class LeadAlertRefused(Exception):
    pass


def _required_text(request: Mapping[str, Any], field_name: str) -> str:
    value = request.get(field_name)
    if not isinstance(value, str) or not value.strip():
        raise LeadAlertRequestInvalid("%s is required" % field_name)
    return value.strip()


def _optional_text(request: Mapping[str, Any], field_name: str) -> str:
    value = request.get(field_name)
    return value.strip() if isinstance(value, str) else ""


def _shortened(text: str, limit: int) -> str:
    single_line = " ".join(text.split())
    return single_line if len(single_line) <= limit else single_line[: limit - 1].rstrip() + "…"


def stable_event_id(inquiry_id: str) -> str:
    return "lead-new-" + hashlib.sha256(inquiry_id.encode("utf-8")).hexdigest()[:32]


def build_event_detail(request: Mapping[str, Any]) -> Dict[str, Any]:
    inquiry_id = _required_text(request, "inquiryId")
    spam_verdict = _required_text(request, "spamVerdict")
    severity = SEVERITY_BY_SPAM_VERDICT.get(spam_verdict)
    if severity is None:
        raise LeadAlertRequestInvalid("spamVerdict %s does not warrant an alert" % spam_verdict)
    inquiry_kind = _required_text(request, "inquiryKind")
    name = _required_text(request, "name")
    company = _optional_text(request, "company")
    who = "%s (%s)" % (name, company) if company else name
    review_note = " Needs review: the spam check was uncertain." if spam_verdict == "uncertain" else ""
    title_prefix = "New %s lead" % inquiry_kind if spam_verdict == "clean" else "New %s lead to review" % inquiry_kind
    facts: Dict[str, Any] = {
        "title": _shortened("%s: %s" % (title_prefix, who), MAXIMUM_TITLE_CHARACTERS),
        "summary": (_shortened(_optional_text(request, "messageExcerpt"), MAXIMUM_EXCERPT_CHARACTERS) or "No message.")
        + review_note,
        "spamVerdict": spam_verdict,
        "inquiryKind": inquiry_kind,
    }
    lead_url = _optional_text(request, "leadUrl")
    if lead_url:
        facts["url"] = lead_url
    received_at = _optional_text(request, "receivedAt") or datetime.now(timezone.utc).isoformat()
    return {
        "schema": 1,
        "eventId": stable_event_id(inquiry_id),
        "kind": LEAD_NOTIFICATION_KIND,
        "product": PROSPECTUS_PRODUCT,
        "occurredAt": received_at,
        "severity": severity,
        "groupKey": "new-leads",
        "facts": facts,
    }


def eventbridge_publisher(client: Any, event_bus_name: str = "default") -> EventPublisher:
    def publish(detail: Mapping[str, Any]) -> None:
        response = client.put_events(
            Entries=[
                {
                    "Source": EVENT_SOURCE,
                    "DetailType": DETAIL_TYPE,
                    "Detail": json.dumps(detail),
                    "EventBusName": event_bus_name,
                }
            ]
        )
        if response.get("FailedEntryCount"):
            raise RuntimeError("EventBridge refused the lead alert event")

    return publish


def handle_lead_alert(request: Any, publish: EventPublisher) -> Dict[str, Any]:
    try:
        if not isinstance(request, Mapping):
            raise LeadAlertRequestInvalid("request must be an object")
        detail = build_event_detail(request)
        parse_event(detail)
    except (LeadAlertRequestInvalid, EventInvalid) as refusal:
        logger.warning(
            "lead alert refused: %s inquiryKind=%s",
            type(refusal).__name__,
            request.get("inquiryKind") if isinstance(request, Mapping) else None,
        )
        raise LeadAlertRefused(type(refusal).__name__) from None
    publish(detail)
    logger.info("lead alert published eventId=%s", detail["eventId"])
    return {"status": "published", "eventId": detail["eventId"]}


def handler(event: Any, context: Any = None) -> Dict[str, Any]:
    import boto3

    publish = eventbridge_publisher(boto3.client("events"), os.environ.get("EVENT_BUS_NAME", "default"))
    return handle_lead_alert(event, publish)
