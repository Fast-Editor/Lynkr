import unittest
from types import SimpleNamespace
from unittest.mock import patch

import server


class CompressionTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.request = server.CompressRequest(
            messages=[{"role": "user", "content": "Sample text. " * 200}]
        )
        metrics = {
            "requests_total": 0,
            "compressions_applied": 0,
            "compressions_skipped": 0,
            "errors": 0,
            "total_tokens_before": 0,
            "total_tokens_after": 0,
        }
        self.enterContext(patch.dict(server.metrics, metrics))

    async def compress_with(self, messages, before, after):
        output = SimpleNamespace(messages=messages, tokens_before=before, tokens_after=after)
        with patch.object(server, "HEADROOM_AVAILABLE", True):
            with patch.object(server, "_compress_fn", return_value=output):
                return await server.compress_messages(self.request)

    async def test_zero_token_failure_preserves_input(self):
        result = await self.compress_with(self.request.messages, 0, 0)

        self.assertFalse(result.compressed)
        self.assertEqual(result.messages, self.request.messages)
        self.assertGreater(result.stats["tokens_before"], 0)
        self.assertEqual(result.stats["tokens_before"], result.stats["tokens_after"])
        self.assertEqual(server.metrics["total_tokens_before"], server.metrics["total_tokens_after"])
        self.assertEqual(server.metrics["errors"], 1)
        self.assertEqual(server.metrics["compressions_applied"], 0)
        self.assertEqual(server.metrics["compressions_skipped"], 1)

    async def test_equal_token_result_is_counted_as_skipped(self):
        result = await self.compress_with(self.request.messages, 470, 470)

        self.assertFalse(result.compressed)
        self.assertEqual(server.metrics["compressions_applied"], 0)
        self.assertEqual(server.metrics["compressions_skipped"], 1)
        self.assertEqual(server.metrics["total_tokens_before"], 470)
        self.assertEqual(server.metrics["total_tokens_after"], 470)

    async def test_real_savings_use_upstream_counts_for_both_totals(self):
        shortened = [{"role": "user", "content": "Sample text."}]
        result = await self.compress_with(shortened, 470, 120)

        self.assertTrue(result.compressed)
        self.assertEqual(result.messages, shortened)
        self.assertEqual(server.metrics["compressions_applied"], 1)
        self.assertEqual(server.metrics["total_tokens_before"], 470)
        self.assertEqual(server.metrics["total_tokens_after"], 120)

    async def test_missing_native_extension_is_degraded_and_preserves_input(self):
        with patch.object(server, "HEADROOM_AVAILABLE", False):
            with patch.object(server, "_compress_fn") as compress:
                health = await server.health_check()
                result = await server.compress_messages(self.request)

        self.assertFalse(health["headroom_loaded"])
        self.assertEqual(health["status"], "degraded")
        compress.assert_not_called()
        self.assertFalse(result.compressed)
        self.assertEqual(result.messages, self.request.messages)
