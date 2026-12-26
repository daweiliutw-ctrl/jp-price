"""配對邏輯測試：python -m unittest discover -s scraper"""
import unittest

from scrape import build_index, clean_tw_name, jp_codes, match, tw_codes


class MatchTest(unittest.TestCase):
    def test_tw_codes_main_first_then_style_and_name(self):
        p = {"code": "482313", "name": "休閒長褲 469930 / 475382",
             "styleText": ["475382 / 05 GRAY", "482313 / 08 DARK GRAY"]}
        self.assertEqual(tw_codes(p), ["482313", "475382", "469930"])

    def test_tw_codes_ignores_non_six_digit(self):
        p = {"code": "485828", "name": "T恤 1234567 12345", "styleText": ["07 GRAY"]}
        self.assertEqual(tw_codes(p), ["485828"])

    def test_jp_codes_own_first(self):
        self.assertEqual(jp_codes({"l1Id": "482992"}, ["491160", "482992"]), ["482992", "491160"])

    def test_search_case_491160_and_482992_both_kept(self):
        codes = jp_codes({"l1Id": "482992"}, ["491160", "482992"])
        self.assertIn("491160", codes)
        self.assertIn("482992", codes)

    def test_match_priority(self):
        own, alt = build_index([("A", ["111111", "222222"]), ("B", ["222222"]), ("C", ["333333", "111111"])])
        # 主編號比中 l1Id 優先於比中 l1Ids
        self.assertEqual(match(["222222"], own, alt), "B")
        self.assertEqual(match(["111111"], own, alt), "A")
        # 主編號（即使只中 l1Ids）優先於其他編號
        own2, alt2 = build_index([("A", ["999999", "444444"]), ("B", ["555555"])])
        self.assertEqual(match(["444444", "555555"], own2, alt2), "A")
        # 主編號不中才比其他編號
        self.assertEqual(match(["000000", "555555"], own2, alt2), "B")
        self.assertIsNone(match(["000000"], own2, alt2))

    def test_clean_tw_name(self):
        self.assertEqual(clean_tw_name("休閒長褲 469930 / 475382 / 479801"), "休閒長褲")
        self.assertEqual(clean_tw_name("Hybrid羽絨連帽外套"), "Hybrid羽絨連帽外套")


if __name__ == "__main__":
    unittest.main()
