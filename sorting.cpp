// Quicksort (Lomuto partition, last element as pivot).
// Average time: O(n log n). Worst-case time: O(n^2) when partitions are
// maximally unbalanced (e.g. already-sorted input with this pivot choice).
#include <iostream>
#include <vector>

int partition(std::vector<int>& v, int lo, int hi) {
    int pivot = v[hi];
    int i = lo - 1;
    for (int j = lo; j < hi; ++j) {
        if (v[j] < pivot) std::swap(v[++i], v[j]);
    }
    std::swap(v[i + 1], v[hi]);
    return i + 1;
}

void quicksort(std::vector<int>& v, int lo, int hi) {
    if (lo < hi) {
        int p = partition(v, lo, hi);
        quicksort(v, lo, p - 1);
        quicksort(v, p + 1, hi);
    }
}

int main() {
    std::vector<int> v = {7, 2, 5, 1, 9, 3, 8};

    std::cout << "Before:";
    for (int x : v) std::cout << " " << x;
    std::cout << "\n";

    quicksort(v, 0, v.size() - 1);

    std::cout << "After: ";
    for (int x : v) std::cout << " " << x;
    std::cout << "\n";
    return 0;
}
