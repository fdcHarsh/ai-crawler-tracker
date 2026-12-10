"""The Python tools agree with the Worker on naming, probes and verification."""
import json, os, subprocess, sys, unittest
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "tools"))
import classify, summary  # noqa: E402

class Tools(unittest.TestCase):
    def test_names_and_probes(self):
        self.assertEqual(classify.classify("Mozilla/5.0 (compatible; GPTBot/1.3)")["name"], "GPTBot")
        self.assertTrue(classify.is_probe("/.env"))
        self.assertTrue(classify.is_probe("/graphql"))
        self.assertFalse(classify.is_probe("/blog/how-to-use-supabase/"))
        self.assertFalse(classify.is_probe("/docs/credentials-and-secrets/"))
        self.assertFalse(classify.is_probe("/docs/private_key_rotation/"))
        self.assertTrue(classify.is_probe("/private_key.pem"))
        self.assertFalse(classify.is_probe("/" + "a" * 295 + ".env-guide/"))
        self.assertTrue(classify.is_probe("/.env" + "/x" * 500))

    def test_unreadable_list_is_unknown(self):
        classify._nets["https://example.invalid/empty.json"] = None
        bot = {"name": "X", "ips": ["https://example.invalid/empty.json"]}
        self.assertIsNone(classify.from_operator(bot, "1.2.3.4"))
        classify._nets["https://example.invalid/list.json"] = classify._load("10.0.0.0/8")
        bot = {"name": "Y", "ips": ["https://example.invalid/list.json"]}
        self.assertTrue(classify.from_operator(bot, "10.1.2.3"))
        self.assertFalse(classify.from_operator(bot, "1.2.3.4"))

    def test_summary_splits(self):
        row = lambda **k: dict({"day": "2026-12-01", "bot": "GPTBot", "operator": "OpenAI", "kind": "ai-training", "genuine": True,
                                "status": 200, "action": "", "host": "example.com", "path": "/", "probe": False, "requests": 1}, **k)
        data = {"rows": [row(requests=5), row(status=403, action="block", requests=2), row(status=403, requests=3),
                         row(genuine=False, requests=4), row(genuine=None, requests=6), row(genuine=None, probe=True, path="/.env", requests=1)]}
        b = summary.summarise(data)[0]
        self.assertEqual((b["real"], b["verified"], b["read"], b["stopped"], b["refused"], b["fake"]), (16, 10, 11, 2, 3, 5))

if __name__ == "__main__":
    unittest.main()
