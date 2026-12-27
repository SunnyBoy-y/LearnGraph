"""Keep real update acceptance polling tolerant of observed Docker transitions."""
import unittest
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location('inapp_acceptance', Path(__file__).with_name('inapp_roundtrip.py'))
acceptance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acceptance)
published_port = acceptance.published_port


class RecreatedApplicationTests(unittest.TestCase):
    def test_recreate_without_a_port_is_a_retryable_transport_failure(self):
        for ports in (None, {}, {'8000/tcp': None}, {'8000/tcp': []}, {'8000/tcp': [{}]}):
            with self.subTest(ports=ports), self.assertRaises(ConnectionError):
                published_port({'NetworkSettings': {'Ports': ports}})

    def test_published_replacement_port_is_used_instead_of_the_previous_port(self):
        before = {'NetworkSettings': {'Ports': {'8000/tcp': [{'HostPort': '41001'}]}}}
        after = {'NetworkSettings': {'Ports': {'8000/tcp': [{'HostPort': '41002'}]}}}
        self.assertEqual(published_port(before), '41001')
        self.assertEqual(published_port(after), '41002')


if __name__ == '__main__':
    unittest.main()
