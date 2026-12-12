import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from caducus.notify.events import parse_event
from caducus.notify.kinds import load_registry

from lead_alert_handler import EVENT_SOURCE, LeadAlertRefused, build_event_detail, eventbridge_publisher, handle_lead_alert

CONFIG_DIRECTORY = os.path.join(os.path.dirname(__file__), "..", "config")


def clean_request(**changes):
    request = {
        "inquiryId": "11111111-1111-4111-8111-111111111111",
        "inquiryKind": "demo",
        "name": "Alex Example",
        "company": "Example Studio",
        "messageExcerpt": "Please show the Papyrus demo\nto our contracts team.",
        "spamVerdict": "clean",
        "leadUrl": "https://prospectus.anth.us/pipeline/prsp-1",
        "receivedAt": "2026-12-11T10:00:00Z",
    }
    request.update(changes)
    return request


class RecordingPublisher:
    def __init__(self):
        self.details = []

    def __call__(self, detail):
        self.details.append(detail)


def test_clean_lead_becomes_a_valid_warning_event():
    publisher = RecordingPublisher()
    result = handle_lead_alert(clean_request(), publisher)
    assert result["status"] == "published"
    event = parse_event(publisher.details[0])
    assert event.kind == "lead.new"
    assert event.severity == "warning"
    assert event.facts["url"] == "https://prospectus.anth.us/pipeline/prsp-1"
    assert "Alex Example (Example Studio)" in event.facts["title"]
    assert "\n" not in event.facts["summary"]


def test_uncertain_lead_is_lower_severity_and_marked_for_review():
    detail = build_event_detail(clean_request(spamVerdict="uncertain"))
    assert detail["severity"] == "info"
    assert "to review" in detail["facts"]["title"]
    assert "Needs review" in detail["facts"]["summary"]


@pytest.mark.parametrize("verdict", ["likely_spam", "unscored", "bogus"])
def test_other_verdicts_are_refused(verdict):
    publisher = RecordingPublisher()
    with pytest.raises(LeadAlertRefused):
        handle_lead_alert(clean_request(spamVerdict=verdict), publisher)
    assert publisher.details == []


def test_missing_inquiry_id_raises_and_publishes_nothing():
    publisher = RecordingPublisher()
    request = clean_request()
    del request["inquiryId"]
    with pytest.raises(LeadAlertRefused):
        handle_lead_alert(request, publisher)
    assert publisher.details == []


def test_non_object_request_raises():
    with pytest.raises(LeadAlertRefused):
        handle_lead_alert("nope", RecordingPublisher())


def test_refusal_log_names_the_reason_class_and_kind_but_not_the_person(caplog):
    with caplog.at_level("INFO"):
        with pytest.raises(LeadAlertRefused):
            handle_lead_alert(clean_request(spamVerdict="bogus"), RecordingPublisher())
    logged = caplog.text
    assert "LeadAlertRequestInvalid" in logged
    assert "demo" in logged
    for private_text in ("Alex Example", "Example Studio", "contracts team"):
        assert private_text not in logged


def test_publish_failure_propagates():
    def failing_publisher(detail):
        raise RuntimeError("bus unavailable")

    with pytest.raises(RuntimeError):
        handle_lead_alert(clean_request(), failing_publisher)


def test_success_logs_the_event_id_and_nothing_about_the_person(caplog):
    with caplog.at_level("INFO"):
        result = handle_lead_alert(clean_request(), RecordingPublisher())
    assert result["status"] == "published"
    assert result["eventId"] in caplog.text
    for private_text in ("Alex Example", "Example Studio", "contracts team"):
        assert private_text not in caplog.text


def test_event_id_is_stable_for_one_inquiry():
    first = build_event_detail(clean_request())["eventId"]
    second = build_event_detail(clean_request(name="Changed Name"))["eventId"]
    other = build_event_detail(clean_request(inquiryId="22222222-2222-4222-8222-222222222222"))["eventId"]
    assert first == second
    assert first != other


def test_long_excerpt_is_shortened():
    detail = build_event_detail(clean_request(messageExcerpt="word " * 500))
    assert len(detail["facts"]["summary"]) < 400


def test_eventbridge_publisher_sends_the_caducus_envelope():
    class FakeEvents:
        def __init__(self):
            self.entries = []

        def put_events(self, Entries):
            self.entries.extend(Entries)
            return {"FailedEntryCount": 0}

    client = FakeEvents()
    handle_lead_alert(clean_request(), eventbridge_publisher(client, "bus"))
    entry = client.entries[0]
    assert entry["Source"] == EVENT_SOURCE == "anthus.prospectus"
    assert entry["DetailType"] == "Notification Requested"
    assert entry["EventBusName"] == "bus"
    assert json.loads(entry["Detail"])["kind"] == "lead.new"


def test_refused_eventbridge_entry_raises_so_the_invoke_retries():
    class RefusingEvents:
        def put_events(self, Entries):
            return {"FailedEntryCount": 1}

    with pytest.raises(RuntimeError):
        handle_lead_alert(clean_request(), eventbridge_publisher(RefusingEvents()))


def test_shipped_kind_registers_with_caducus():
    registry = load_registry(CONFIG_DIRECTORY)
    kind = registry.get("lead.new")
    assert kind is not None and kind.klass == "operator" and kind.channels == ("email",)


def test_build_refuses_a_wheel_whose_hash_does_not_match(tmp_path):
    from build_lambda_package import build_lambda_package

    with pytest.raises(RuntimeError):
        build_lambda_package(tmp_path / "out", b"not the pinned wheel")


def test_build_unpacks_the_wheel_and_adds_handler_and_kind_config(tmp_path):
    import hashlib
    import io
    import zipfile

    from build_lambda_package import build_lambda_package

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as wheel:
        wheel.writestr("caducus/__init__.py", "")
    wheel_bytes = buffer.getvalue()
    build_lambda_package(tmp_path / "out", wheel_bytes, hashlib.sha256(wheel_bytes).hexdigest())
    assert (tmp_path / "out" / "caducus" / "__init__.py").exists()
    assert (tmp_path / "out" / "lead_alert_handler.py").exists()
    assert (tmp_path / "out" / "config" / "notification-kinds.json").exists()
