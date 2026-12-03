import unittest
import run

class ValidationTests(unittest.TestCase):
    def test_plan_no_gpu(self):
        a = run.parser().parse_args(["--suite", "all", "--rates", "1,4", "--repeats", "2"])
        self.assertEqual(len(run.plan(a)), 11)
        self.assertFalse(a.yes)

    def test_invalid_rate(self):
        for rate in ("0", "nan", "inf", "1,1"):
            with self.assertRaises(ValueError):
                run.plan(run.parser().parse_args(["--rates", rate]))

    def test_prediction_failure_is_distinct(self):
        data = {"completed": 600, "request_throughput": 3.77, "median_tpot_ms": 102.5}
        row = run.classify(data, 4, {"tpot": .021, "ttft": .5, "maxRate": 3.56})
        self.assertEqual(row["status"], "MEASURED")
        self.assertEqual(row["accuracy_gate"], "FAIL")

    def test_unknown_not_pass(self):
        self.assertEqual(run.classify({"completed": 1, "request_throughput": 1, "median_tpot_ms": 20}, 1)["accuracy_gate"], "NOT_EVALUATED")
        self.assertEqual(run.classify({}, 1)["status"], "FAIL")

if __name__ == "__main__":
    unittest.main()
