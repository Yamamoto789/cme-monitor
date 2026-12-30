import unittest
from verify import timestamp, verdict


class Check(unittest.TestCase):
    def setUp(self):
        self.a = dict(chart="NQ", exchange="CME", securityCode="NQH7", state="subscribed",
                      capturedUtc="2026-12-29T18:00:00Z", withId=20, idBatches=4,
                      lastIdUtc="2026-12-29T18:00:00Z", snapshotIds=500)
        self.a["lastSourceNs"] = int(timestamp(self.a["lastIdUtc"])) * 10**9
        self.b = dict(self.a, capturedUtc="2026-12-29T18:00:05Z", withId=155, idBatches=10,
                      lastIdUtc="2026-12-29T18:00:05Z", lastSourceNs=self.a["lastSourceNs"]+5*10**9)
        self.now = timestamp(self.b["capturedUtc"]) + .2

    def test_fraction(self):
        for digits in range(8):
            t="2026-12-29T18:00:00"
            self.assertAlmostEqual(timestamp(t+"."+"1234567"[:digits]+"Z")-timestamp(t+"Z"),
                                   float("0."+"1234567"[:digits]),places=5)

    def test_recent(self):
        self.assertIn("接近", verdict(self.a,self.b,self.now))

    def test_reject(self):
        for change in (dict(idBatches=4,withId=20,trades=1000,snapshotIds=700),dict(idBatches=5),
                       dict(lastSourceNs=None),dict(state="failed"),dict(chart="ES"),
                       dict(lastSourceNs=self.a["lastSourceNs"]),dict(capturedUtc=self.a["capturedUtc"]),
                       dict(lastIdUtc=None),dict(withId=20),dict(lastSourceNs=self.b["lastSourceNs"]+60*10**9)):
            with self.subTest(change=change):
                self.assertNotIn("接近",verdict(self.a,dict(self.b,**change),self.now))
        self.assertNotIn("接近",verdict(self.a,self.b,self.now+18))

    def test_delayed(self):
        for r in self.a,self.b:
            r["lastSourceNs"] -= 900*10**9
        self.assertIn("落後", verdict(self.a,self.b,self.now))
