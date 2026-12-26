import unittest
from unittest.mock import Mock

from mcp_transport import RateLimited, dispatch, retry_delay


def call(name, **args):
    return {"jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": {"name": name, "arguments": args}}


class Transport(unittest.TestCase):
    def test_read_retry_once_only_for_a_short_http_delay(self):
        for msg in [call("list_tasks"), call("search_context", localOnly=True),
                    {"method": "tools/list", "id": 7}]:
            reply = {"id": 7, "result": {"untouched": True}}
            send = Mock(side_effect=[RateLimited("1"), reply])
            sleep = Mock()
            self.assertIs(dispatch(msg, send, sleep), reply)
            sleep.assert_called_once_with(1)
            self.assertEqual(send.call_count, 2)
            send = Mock(side_effect=RateLimited("0"))
            self.assertEqual(dispatch(msg, send, Mock())["error"]["data"]["automaticRetries"], 1)
            self.assertEqual(send.call_count, 2)

    def test_no_replay_or_raw_payload(self):
        for msg in [call("create_task"), call("report_task_progress"), call("future_tool"),
                    call("search_context"), call("search_context", localOnly=1)]:
            send = Mock(side_effect=RateLimited("1"))
            response = dispatch(msg, send)
            self.assertEqual(response["id"], 7)
            self.assertEqual(response["error"]["data"]["httpStatus"], 429)
            self.assertIn("receipt", response["error"]["message"])
            send.assert_called_once_with(msg)
        for delay in ["50", None, "1.5", "-1", "x" * 100, "private text"]:
            send = Mock(side_effect=RateLimited(delay))
            err = dispatch(call("get_task"), send)["error"]
            self.assertEqual(err["data"]["retryAfterSeconds"], 50 if delay == "50" else None)
            self.assertNotIn("private text", str(err))
            self.assertEqual(send.call_count, 1)
        self.assertEqual(retry_delay("Sun, 06 Nov 1994 08:49:37 GMT"), 0)
        self.assertIsNone(dispatch({"method": "notifications/initialized"}, Mock(side_effect=RateLimited("1"))))

    def test_transport_timeout_and_application_errors_never_retry(self):
        send = Mock(side_effect=TimeoutError())
        with self.assertRaises(TimeoutError):
            dispatch(call("get_task"), send)
        self.assertEqual(send.call_count, 1)
        reply = {"id": 7, "result": {"isError": True, "message": "429"}}
        send = Mock(return_value=reply)
        self.assertIs(dispatch(call("get_task"), send), reply)
        self.assertEqual(send.call_count, 1)
